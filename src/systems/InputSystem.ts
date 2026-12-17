import { World, Entity } from "../ecs/World";
import { Transform } from "../components/Transform";
import { Collider } from "../components/Collider";
import { Physics } from "../components/Physics";
import { Vector2D } from "../core/Vector2D";
import { EngineConfig } from "../utils/EngineConfig";
import { PhysicsSystem } from "./PhysicsSystem";

export type ToolMode = "grab" | "box" | "circle" | "ramp" | "blast";

export interface ToolPreview {
  mode: ToolMode;
  start: Vector2D;
  end: Vector2D;
}

export interface GrabConstraintVisual {
  anchorWorld: Vector2D;
  pointer: Vector2D;
}

export interface InputToolCallbacks {
  onSpawnBox: (x: number, y: number, width: number, height: number) => void;
  onSpawnCircle: (x: number, y: number, radius: number) => void;
  onSpawnRamp: (x1: number, y1: number, x2: number, y2: number) => void;
  onBlast: (x: number, y: number, radius: number) => void;
  onToolChange?: (mode: ToolMode) => void;
}

const FLING_STALE_MS = 85;
const MAX_FLING_SPEED = 1400;
const MAX_SPRING_ACCEL = 12000;
const BLAST_RADIUS = 260;
const BLAST_IMPULSE = 780;

export class InputSystem {
  private pointer = new Vector2D();
  private pointerVelocity = new Vector2D();
  private lastPointer = new Vector2D();
  private dragStart = new Vector2D();
  private localAnchor = new Vector2D();
  private lastMoveTime = performance.now();
  private isPointerDown = false;
  private grabbedEntity: Entity | null = null;
  private toolMode: ToolMode = "grab";
  private currentWorld: World | null = null;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly physicsSystem: PhysicsSystem,
    private readonly callbacks: InputToolCallbacks,
  ) {
    canvas.addEventListener("pointerdown", this.handlePointerDown);
    canvas.addEventListener("pointermove", this.handlePointerMove);
    canvas.addEventListener("pointerup", this.handlePointerUp);
    canvas.addEventListener("pointercancel", this.handlePointerUp);
    canvas.addEventListener("contextmenu", (event) => event.preventDefault());
  }

  get selectedEntity(): Entity | null {
    return this.grabbedEntity;
  }

  get mode(): ToolMode {
    return this.toolMode;
  }

  setMode(mode: ToolMode): void {
    if (this.toolMode === mode) return;
    this.toolMode = mode;
    this.grabbedEntity = null;
    this.isPointerDown = false;
    this.callbacks.onToolChange?.(mode);
  }

  getToolPreview(): ToolPreview | null {
    if (!this.isPointerDown) return null;
    if (this.toolMode === "box" || this.toolMode === "circle" || this.toolMode === "ramp") {
      return {
        mode: this.toolMode,
        start: this.dragStart.clone(),
        end: this.pointer.clone(),
      };
    }
    return null;
  }

  getGrabVisual(world: World): GrabConstraintVisual | null {
    if (!this.isPointerDown || this.toolMode !== "grab" || this.grabbedEntity === null) return null;
    const transform = world.getComponent<Transform>(this.grabbedEntity, "transform");
    if (!transform) return null;

    const anchorWorld = this.getWorldAnchor(transform);
    return {
      anchorWorld,
      pointer: this.pointer.clone(),
    };
  }

  update(world: World, dt: number): void {
    if (!this.isPointerDown || this.toolMode !== "grab" || this.grabbedEntity === null) return;

    const transform = world.getComponent<Transform>(this.grabbedEntity, "transform");
    const physics = world.getComponent<Physics>(this.grabbedEntity, "physics");
    const collider = world.getComponent<Collider>(this.grabbedEntity, "collider");
    if (!transform || !physics || !collider || collider.isStatic) return;

    this.physicsSystem.wake(world, this.grabbedEntity);

    const cos = Math.cos(transform.angle);
    const sin = Math.sin(transform.angle);
    const rX = this.localAnchor.x * cos - this.localAnchor.y * sin;
    const rY = this.localAnchor.x * sin + this.localAnchor.y * cos;
    const worldAnchorX = transform.position.x + rX;
    const worldAnchorY = transform.position.y + rY;

    const vAnchorX = physics.velocity.x - physics.angularVelocity * rY;
    const vAnchorY = physics.velocity.y + physics.angularVelocity * rX;

    const dx = this.pointer.x - worldAnchorX;
    const dy = this.pointer.y - worldAnchorY;

    const stiffness = Math.max(EngineConfig.physics.dragStiffness, 56);
    const damping = Math.max(EngineConfig.physics.dragDamping, 10);

    let accelX = dx * stiffness - vAnchorX * damping;
    let accelY = dy * stiffness - vAnchorY * damping;
    const accelMag = Math.hypot(accelX, accelY);
    if (accelMag > MAX_SPRING_ACCEL) {
      const scale = MAX_SPRING_ACCEL / accelMag;
      accelX *= scale;
      accelY *= scale;
    }

    const impulseX = accelX * physics.mass * dt;
    const impulseY = accelY * physics.mass * dt;

    physics.velocity.x += impulseX * physics.invMass;
    physics.velocity.y += impulseY * physics.invMass;
    physics.angularVelocity += (rX * impulseY - rY * impulseX) * physics.invInertia;
    physics.angularVelocity *= Math.max(0, 1 - 3.5 * dt);
  }

  deleteSelected(world: World): void {
    if (this.grabbedEntity === null) return;
    world.destroyEntity(this.grabbedEntity);
    this.grabbedEntity = null;
    this.isPointerDown = false;
  }

  dispose(): void {
    this.canvas.removeEventListener("pointerdown", this.handlePointerDown);
    this.canvas.removeEventListener("pointermove", this.handlePointerMove);
    this.canvas.removeEventListener("pointerup", this.handlePointerUp);
    this.canvas.removeEventListener("pointercancel", this.handlePointerUp);
  }

  bindWorld(world: World): void {
    this.currentWorld = world;
    this.grabbedEntity = null;
    this.isPointerDown = false;
  }

  private handlePointerDown = (event: PointerEvent): void => {
    if (!this.currentWorld || event.button !== 0) return;
    this.updatePointer(event, true);
    this.isPointerDown = true;
    this.dragStart.set(this.pointer.x, this.pointer.y);

    if (this.toolMode === "blast") {
      this.applyRadialBlast(this.currentWorld, this.pointer.x, this.pointer.y);
      this.callbacks.onBlast(this.pointer.x, this.pointer.y, BLAST_RADIUS);
      this.isPointerDown = false;
      return;
    }

    if (this.toolMode === "grab") {
      this.grabbedEntity = this.pickEntity(this.currentWorld, this.pointer.x, this.pointer.y);
      if (this.grabbedEntity !== null) {
        const transform = this.currentWorld.getComponent<Transform>(this.grabbedEntity, "transform")!;
        const dx = this.pointer.x - transform.position.x;
        const dy = this.pointer.y - transform.position.y;
        const cos = Math.cos(-transform.angle);
        const sin = Math.sin(-transform.angle);
        this.localAnchor.set(dx * cos - dy * sin, dx * sin + dy * cos);

        this.physicsSystem.wake(this.currentWorld, this.grabbedEntity);
        this.canvas.setPointerCapture(event.pointerId);
      }
      return;
    }

    this.canvas.setPointerCapture(event.pointerId);
  };

  private handlePointerMove = (event: PointerEvent): void => {
    this.updatePointer(event, false);
  };

  private handlePointerUp = (event: PointerEvent): void => {
    if (!this.currentWorld || !this.isPointerDown) {
      this.isPointerDown = false;
      this.grabbedEntity = null;
      return;
    }

    this.updatePointer(event, false);

    if (this.toolMode === "grab" && this.grabbedEntity !== null) {
      const physics = this.currentWorld.getComponent<Physics>(this.grabbedEntity, "physics");
      const collider = this.currentWorld.getComponent<Collider>(this.grabbedEntity, "collider");
      const msSinceMove = performance.now() - this.lastMoveTime;

      if (physics && collider && !collider.isStatic && msSinceMove <= FLING_STALE_MS) {
        let flingX = this.pointerVelocity.x * 0.35;
        let flingY = this.pointerVelocity.y * 0.35;
        const flingSpeed = Math.hypot(flingX, flingY);
        if (flingSpeed > MAX_FLING_SPEED) {
          const scale = MAX_FLING_SPEED / flingSpeed;
          flingX *= scale;
          flingY *= scale;
        }
        physics.velocity.x += flingX;
        physics.velocity.y += flingY;
        this.physicsSystem.wake(this.currentWorld, this.grabbedEntity);
      }
    } else if (this.toolMode === "box") {
      const dx = Math.abs(this.pointer.x - this.dragStart.x);
      const dy = Math.abs(this.pointer.y - this.dragStart.y);
      if (dx > 16 || dy > 16) {
        const w = Math.max(22, Math.min(260, dx));
        const h = Math.max(22, Math.min(260, dy));
        const cx = (this.dragStart.x + this.pointer.x) * 0.5;
        const cy = (this.dragStart.y + this.pointer.y) * 0.5;
        this.callbacks.onSpawnBox(cx, cy, w, h);
      } else {
        const size = 30 + Math.random() * 18;
        this.callbacks.onSpawnBox(this.pointer.x, this.pointer.y, size, size);
      }
    } else if (this.toolMode === "circle") {
      const dist = Math.hypot(this.pointer.x - this.dragStart.x, this.pointer.y - this.dragStart.y);
      if (dist > 14) {
        const radius = Math.max(12, Math.min(110, dist));
        this.callbacks.onSpawnCircle(this.dragStart.x, this.dragStart.y, radius);
      } else {
        const radius = 15 + Math.random() * 10;
        this.callbacks.onSpawnCircle(this.pointer.x, this.pointer.y, radius);
      }
    } else if (this.toolMode === "ramp") {
      const dist = Math.hypot(this.pointer.x - this.dragStart.x, this.pointer.y - this.dragStart.y);
      if (dist >= 24) {
        this.callbacks.onSpawnRamp(this.dragStart.x, this.dragStart.y, this.pointer.x, this.pointer.y);
      } else {
        this.callbacks.onSpawnRamp(this.pointer.x - 90, this.pointer.y, this.pointer.x + 90, this.pointer.y);
      }
    }

    this.isPointerDown = false;
    this.grabbedEntity = null;
    if (this.canvas.hasPointerCapture(event.pointerId)) {
      this.canvas.releasePointerCapture(event.pointerId);
    }
  };

  private applyRadialBlast(world: World, cx: number, cy: number): void {
    const entities = world.query("transform", "collider", "physics");
    for (const entity of entities) {
      const collider = world.getComponent<Collider>(entity, "collider")!;
      if (collider.isStatic) continue;

      const transform = world.getComponent<Transform>(entity, "transform")!;
      const physics = world.getComponent<Physics>(entity, "physics")!;
      if (physics.invMass === 0) continue;

      const dx = transform.position.x - cx;
      const dy = transform.position.y - cy;
      const dist = Math.hypot(dx, dy);
      if (dist > BLAST_RADIUS) continue;

      this.physicsSystem.wake(world, entity);

      const falloff = 1 - dist / BLAST_RADIUS;
      const strength = BLAST_IMPULSE * (0.35 + 0.65 * falloff) * falloff;
      const nx = dist > 1e-4 ? dx / dist : 0;
      const ny = dist > 1e-4 ? dy / dist : -1;

      physics.velocity.x += nx * strength;
      physics.velocity.y += ny * strength - 110 * falloff;
      physics.angularVelocity += (nx * 0.8 - ny * 0.4) * falloff * 2.5;
    }
  }

  private updatePointer(event: MouseEvent | PointerEvent, resetVelocity: boolean): void {
    const rect = this.canvas.getBoundingClientRect();
    const now = performance.now();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;

    if (resetVelocity) {
      this.lastPointer.set(x, y);
      this.pointer.set(x, y);
      this.pointerVelocity.set(0, 0);
      this.lastMoveTime = now;
      return;
    }

    const dt = Math.max((now - this.lastMoveTime) / 1000, 1 / 240);
    const moved = Math.hypot(x - this.pointer.x, y - this.pointer.y);

    this.lastPointer.set(this.pointer.x, this.pointer.y);
    this.pointer.set(x, y);

    if (moved > 0.5) {
      const vx = (this.pointer.x - this.lastPointer.x) / dt;
      const vy = (this.pointer.y - this.lastPointer.y) / dt;
      this.pointerVelocity.set(
        this.pointerVelocity.x * 0.35 + vx * 0.65,
        this.pointerVelocity.y * 0.35 + vy * 0.65,
      );
      this.lastMoveTime = now;
    }
  }

  private getWorldAnchor(transform: Transform): Vector2D {
    const cos = Math.cos(transform.angle);
    const sin = Math.sin(transform.angle);
    return new Vector2D(
      transform.position.x + this.localAnchor.x * cos - this.localAnchor.y * sin,
      transform.position.y + this.localAnchor.x * sin + this.localAnchor.y * cos,
    );
  }

  private pickEntity(world: World, x: number, y: number): Entity | null {
    const entities = world.query("transform", "collider", "physics");
    for (let i = entities.length - 1; i >= 0; i--) {
      const entity = entities[i];
      const collider = world.getComponent<Collider>(entity, "collider")!;
      if (collider.isStatic) continue;

      const transform = world.getComponent<Transform>(entity, "transform")!;
      if (this.containsPoint(transform, collider, x, y)) return entity;
    }
    return null;
  }

  private containsPoint(transform: Transform, collider: Collider, x: number, y: number): boolean {
    const dx = x - transform.position.x;
    const dy = y - transform.position.y;

    if (collider.shape === "circle") {
      const radius = collider.width / 2;
      return dx * dx + dy * dy <= radius * radius;
    }

    const cos = Math.cos(-transform.angle);
    const sin = Math.sin(-transform.angle);
    const localX = dx * cos - dy * sin;
    const localY = dx * sin + dy * cos;

    if (collider.vertices.length === 0) {
      return Math.abs(localX) <= collider.width / 2 && Math.abs(localY) <= collider.height / 2;
    }

    let inside = false;
    const verts = collider.vertices;
    for (let i = 0, j = verts.length - 1; i < verts.length; j = i++) {
      const vi = verts[i];
      const vj = verts[j];
      const intersects = vi.y > localY !== vj.y > localY && localX < ((vj.x - vi.x) * (localY - vi.y)) / (vj.y - vi.y) + vi.x;
      if (intersects) inside = !inside;
    }
    return inside;
  }
}
