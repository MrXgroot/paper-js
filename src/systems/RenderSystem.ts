import { World } from "../ecs/World";
import { Transform } from "../components/Transform";
import { Sprite } from "../components/Sprite";
import { Physics } from "../components/Physics";
import { Collider } from "../components/Collider";
import { EngineConfig } from "../utils/EngineConfig";
import { CollisionSystem } from "./CollisionSystem";
import { GrabConstraintVisual, ToolPreview } from "./InputSystem";

export interface SplashParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  radius: number;
}

export interface BlastRing {
  x: number;
  y: number;
  maxRadius: number;
  age: number;
  duration: number;
}

export interface OceanRenderState {
  active: boolean;
  time: number;
  baseY: number;
  waveHeightAt: (x: number, time: number) => number;
  splashes: SplashParticle[];
}

export interface RenderExtras {
  ocean?: OceanRenderState;
  grabVisual?: GrabConstraintVisual | null;
  toolPreview?: ToolPreview | null;
  blasts?: BlastRing[];
}

export class RenderSystem {
  private ctx: CanvasRenderingContext2D;
  private cssWidth = 0;
  private cssHeight = 0;
  private dpr = 1;

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext("2d")!;
    this.resize();
  }

  get width(): number {
    return this.cssWidth;
  }

  get height(): number {
    return this.cssHeight;
  }

  resize(): void {
    this.dpr = Math.max(1, window.devicePixelRatio || 1);
    this.cssWidth = window.innerWidth;
    this.cssHeight = window.innerHeight;

    this.canvas.style.width = `${this.cssWidth}px`;
    this.canvas.style.height = `${this.cssHeight}px`;
    this.canvas.width = Math.floor(this.cssWidth * this.dpr);
    this.canvas.height = Math.floor(this.cssHeight * this.dpr);

    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.ctx.imageSmoothingEnabled = true;
    this.ctx.imageSmoothingQuality = "high";
  }

  update(world: World, alpha: number, collisionSystem: CollisionSystem, extras: RenderExtras = {}): void {
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.ctx.clearRect(0, 0, this.cssWidth, this.cssHeight);
    this.drawBackground();

    if (EngineConfig.debug.enabled && EngineConfig.debug.showGrid) {
      this.drawGrid();
    }

    if (extras.ocean?.active) {
      this.drawOceanBackLayer(extras.ocean);
    }

    const entities = world.query("transform", "sprite", "collider");
    for (const entity of entities) {
      const transform = world.getComponent<Transform>(entity, "transform")!;
      const sprite = world.getComponent<Sprite>(entity, "sprite")!;
      const collider = world.getComponent<Collider>(entity, "collider")!;
      const physics = world.getComponent<Physics>(entity, "physics");

      const x = transform.previousPosition.x + (transform.position.x - transform.previousPosition.x) * alpha;
      const y = transform.previousPosition.y + (transform.position.y - transform.previousPosition.y) * alpha;
      const angle = transform.previousAngle + (transform.angle - transform.previousAngle) * alpha;

      this.drawShape(x, y, angle, sprite, collider, physics);

      if (EngineConfig.debug.enabled) {
        this.drawEntityDebug(x, y, angle, transform, collider, physics);
      }
    }

    if (extras.ocean?.active) {
      this.drawOceanFrontLayer(extras.ocean);
    }

    if (extras.blasts && extras.blasts.length > 0) {
      this.drawBlastRings(extras.blasts);
    }

    if (extras.grabVisual) {
      this.drawGrabConstraint(extras.grabVisual);
    }

    if (extras.toolPreview) {
      this.drawToolPreview(extras.toolPreview);
    }

    if (EngineConfig.debug.enabled) {
      this.drawCollisionDebug(collisionSystem);
    }
  }

  private drawBackground(): void {
    const gradient = this.ctx.createLinearGradient(0, 0, this.cssWidth, this.cssHeight);
    gradient.addColorStop(0, "#0b0e14");
    gradient.addColorStop(0.55, "#111621");
    gradient.addColorStop(1, "#090b10");
    this.ctx.fillStyle = gradient;
    this.ctx.fillRect(0, 0, this.cssWidth, this.cssHeight);
  }

  private drawOceanBackLayer(ocean: OceanRenderState): void {
    const step = 14;
    this.ctx.save();
    this.ctx.beginPath();
    this.ctx.moveTo(0, this.cssHeight);
    for (let x = 0; x <= this.cssWidth + step; x += step) {
      const secondaryY =
        ocean.baseY -
        6 +
        Math.sin(x * 0.009 - ocean.time * 1.45) * 11 +
        Math.cos(x * 0.021 + ocean.time * 0.9) * 5;
      this.ctx.lineTo(x, secondaryY);
    }
    this.ctx.lineTo(this.cssWidth, this.cssHeight);
    this.ctx.closePath();
    this.ctx.fillStyle = "rgba(32, 112, 178, 0.20)";
    this.ctx.fill();
    this.ctx.restore();
  }

  private drawOceanFrontLayer(ocean: OceanRenderState): void {
    const step = 12;
    this.ctx.save();
    this.ctx.beginPath();
    this.ctx.moveTo(0, this.cssHeight);
    for (let x = 0; x <= this.cssWidth + step; x += step) {
      this.ctx.lineTo(x, ocean.waveHeightAt(x, ocean.time));
    }
    this.ctx.lineTo(this.cssWidth, this.cssHeight);
    this.ctx.closePath();

    const waterGrad = this.ctx.createLinearGradient(0, ocean.baseY - 24, 0, this.cssHeight);
    waterGrad.addColorStop(0, "rgba(56, 189, 248, 0.34)");
    waterGrad.addColorStop(0.45, "rgba(14, 116, 144, 0.42)");
    waterGrad.addColorStop(1, "rgba(12, 54, 88, 0.56)");
    this.ctx.fillStyle = waterGrad;
    this.ctx.fill();

    // Crisp surface crest line
    this.ctx.beginPath();
    for (let x = 0; x <= this.cssWidth + step; x += step) {
      const y = ocean.waveHeightAt(x, ocean.time);
      if (x === 0) this.ctx.moveTo(x, y);
      else this.ctx.lineTo(x, y);
    }
    this.ctx.strokeStyle = "rgba(186, 230, 253, 0.65)";
    this.ctx.lineWidth = 2;
    this.ctx.stroke();

    // Splash particles
    for (const p of ocean.splashes) {
      const alpha = Math.max(0, p.life / p.maxLife);
      this.ctx.fillStyle = `rgba(186, 230, 253, ${(alpha * 0.85).toFixed(3)})`;
      this.ctx.beginPath();
      this.ctx.arc(p.x, p.y, p.radius * (0.5 + 0.5 * alpha), 0, Math.PI * 2);
      this.ctx.fill();
    }

    this.ctx.restore();
  }

  private drawGrabConstraint(grab: GrabConstraintVisual): void {
    this.ctx.save();
    this.ctx.strokeStyle = "rgba(147, 167, 255, 0.85)";
    this.ctx.lineWidth = 2;
    this.ctx.setLineDash([5, 4]);
    this.ctx.beginPath();
    this.ctx.moveTo(grab.anchorWorld.x, grab.anchorWorld.y);
    this.ctx.lineTo(grab.pointer.x, grab.pointer.y);
    this.ctx.stroke();
    this.ctx.setLineDash([]);

    this.ctx.fillStyle = "#e0e7ff";
    this.ctx.beginPath();
    this.ctx.arc(grab.anchorWorld.x, grab.anchorWorld.y, 4, 0, Math.PI * 2);
    this.ctx.fill();

    this.ctx.strokeStyle = "rgba(147, 167, 255, 0.9)";
    this.ctx.lineWidth = 1.5;
    this.ctx.beginPath();
    this.ctx.arc(grab.pointer.x, grab.pointer.y, 8, 0, Math.PI * 2);
    this.ctx.stroke();
    this.ctx.restore();
  }

  private drawToolPreview(preview: ToolPreview): void {
    this.ctx.save();
    this.ctx.strokeStyle = "rgba(147, 167, 255, 0.85)";
    this.ctx.fillStyle = "rgba(147, 167, 255, 0.14)";
    this.ctx.lineWidth = 1.5;
    this.ctx.setLineDash([6, 4]);

    if (preview.mode === "box") {
      const dx = Math.abs(preview.end.x - preview.start.x);
      const dy = Math.abs(preview.end.y - preview.start.y);
      const w = dx > 16 || dy > 16 ? Math.max(22, Math.min(260, dx)) : 36;
      const h = dx > 16 || dy > 16 ? Math.max(22, Math.min(260, dy)) : 36;
      const cx = dx > 16 || dy > 16 ? (preview.start.x + preview.end.x) * 0.5 : preview.end.x;
      const cy = dx > 16 || dy > 16 ? (preview.start.y + preview.end.y) * 0.5 : preview.end.y;
      this.ctx.fillRect(cx - w / 2, cy - h / 2, w, h);
      this.ctx.strokeRect(cx - w / 2, cy - h / 2, w, h);
    } else if (preview.mode === "circle") {
      const dist = Math.hypot(preview.end.x - preview.start.x, preview.end.y - preview.start.y);
      const r = dist > 14 ? Math.max(12, Math.min(110, dist)) : 20;
      const cx = dist > 14 ? preview.start.x : preview.end.x;
      const cy = dist > 14 ? preview.start.y : preview.end.y;
      this.ctx.beginPath();
      this.ctx.arc(cx, cy, r, 0, Math.PI * 2);
      this.ctx.fill();
      this.ctx.stroke();
    } else if (preview.mode === "ramp") {
      const dx = preview.end.x - preview.start.x;
      const dy = preview.end.y - preview.start.y;
      const len = Math.hypot(dx, dy);
      const cx = len >= 24 ? (preview.start.x + preview.end.x) * 0.5 : preview.end.x;
      const cy = len >= 24 ? (preview.start.y + preview.end.y) * 0.5 : preview.end.y;
      const width = len >= 24 ? len : 180;
      const angle = len >= 24 ? Math.atan2(dy, dx) : 0;

      this.ctx.translate(cx, cy);
      this.ctx.rotate(angle);
      this.ctx.fillRect(-width / 2, -9, width, 18);
      this.ctx.strokeRect(-width / 2, -9, width, 18);
    }

    this.ctx.restore();
  }

  private drawBlastRings(blasts: BlastRing[]): void {
    this.ctx.save();
    for (const blast of blasts) {
      const t = Math.min(1, blast.age / blast.duration);
      const radius = 14 + (blast.maxRadius - 14) * (1 - Math.pow(1 - t, 2));
      const alpha = (1 - t) * 0.7;
      this.ctx.strokeStyle = `rgba(255, 184, 108, ${alpha.toFixed(3)})`;
      this.ctx.lineWidth = 2.5 * (1 - t * 0.6);
      this.ctx.beginPath();
      this.ctx.arc(blast.x, blast.y, radius, 0, Math.PI * 2);
      this.ctx.stroke();
    }
    this.ctx.restore();
  }

  private drawShape(x: number, y: number, angle: number, sprite: Sprite, collider: Collider, physics?: Physics): void {
    const isSleepingBody = !collider.isStatic && Boolean(physics?.isSleeping) && EngineConfig.debug.showSleeping;

    this.ctx.save();
    this.ctx.translate(x, y);
    this.ctx.rotate(angle);
    this.ctx.shadowColor = isSleepingBody ? "transparent" : `${sprite.color}44`;
    this.ctx.shadowBlur = isSleepingBody ? 0 : 12;
    this.ctx.fillStyle = isSleepingBody ? "#5d6878" : sprite.color;

    if (collider.shape === "circle") {
      this.ctx.beginPath();
      this.ctx.arc(0, 0, collider.width / 2, 0, Math.PI * 2);
      this.ctx.fill();
      this.ctx.shadowBlur = 0;
      this.ctx.strokeStyle = "rgba(255,255,255,0.24)";
      this.ctx.lineWidth = 1.25;
      this.ctx.beginPath();
      this.ctx.moveTo(0, 0);
      this.ctx.lineTo(collider.width / 2, 0);
      this.ctx.stroke();
    } else if (collider.vertices.length > 0) {
      this.ctx.beginPath();
      this.ctx.moveTo(collider.vertices[0].x, collider.vertices[0].y);
      for (let i = 1; i < collider.vertices.length; i++) {
        this.ctx.lineTo(collider.vertices[i].x, collider.vertices[i].y);
      }
      this.ctx.closePath();
      this.ctx.fill();
    } else {
      const radius = Math.min(5, sprite.width / 4, sprite.height / 4);
      this.roundRect(-sprite.width / 2, -sprite.height / 2, sprite.width, sprite.height, radius);
      this.ctx.fill();
      this.ctx.shadowBlur = 0;
      this.ctx.strokeStyle = collider.isStatic ? "rgba(255,255,255,0.08)" : "rgba(255,255,255,0.14)";
      this.ctx.lineWidth = 1;
      this.ctx.stroke();
    }

    this.ctx.restore();
  }

  private drawEntityDebug(x: number, y: number, angle: number, transform: Transform, collider: Collider, physics?: Physics): void {
    if (EngineConfig.debug.showBoundingBox) {
      // World-space AABB
      const aabb = this.computeAABB(x, y, angle, collider);
      this.ctx.save();
      this.ctx.strokeStyle = !collider.isStatic && physics?.isSleeping ? "rgba(119, 131, 148, 0.55)" : "rgba(57, 213, 255, 0.45)";
      this.ctx.lineWidth = 1;
      this.ctx.setLineDash([4, 4]);
      this.ctx.strokeRect(aabb.minX, aabb.minY, aabb.maxX - aabb.minX, aabb.maxY - aabb.minY);
      this.ctx.restore();

      // Rotated collider wireframe
      this.ctx.save();
      this.ctx.translate(x, y);
      this.ctx.rotate(angle);
      this.ctx.strokeStyle = !collider.isStatic && physics?.isSleeping ? "#778394" : "#39d5ff";
      this.ctx.lineWidth = 1;
      if (collider.shape === "circle") {
        this.ctx.beginPath();
        this.ctx.arc(0, 0, collider.width / 2, 0, Math.PI * 2);
        this.ctx.stroke();
      } else if (collider.vertices.length > 0) {
        this.ctx.beginPath();
        this.ctx.moveTo(collider.vertices[0].x, collider.vertices[0].y);
        for (let i = 1; i < collider.vertices.length; i++) this.ctx.lineTo(collider.vertices[i].x, collider.vertices[i].y);
        this.ctx.closePath();
        this.ctx.stroke();
      } else {
        this.ctx.strokeRect(-collider.width / 2, -collider.height / 2, collider.width, collider.height);
      }
      this.ctx.restore();
    }

    if (EngineConfig.debug.showVelocity && physics && !collider.isStatic) {
      this.ctx.save();
      this.ctx.strokeStyle = "#6cffb0";
      this.ctx.lineWidth = 1.5;
      this.ctx.beginPath();
      this.ctx.moveTo(x, y);
      this.ctx.lineTo(x + physics.velocity.x * 0.08, y + physics.velocity.y * 0.08);
      this.ctx.stroke();
      this.ctx.restore();
    }
  }

  private computeAABB(x: number, y: number, angle: number, collider: Collider): { minX: number; minY: number; maxX: number; maxY: number } {
    if (collider.shape === "circle") {
      const r = collider.width / 2;
      return { minX: x - r, minY: y - r, maxX: x + r, maxY: y + r };
    }

    if (collider.vertices.length > 0) {
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const v of collider.vertices) {
        const vx = x + v.x * cos - v.y * sin;
        const vy = y + v.x * sin + v.y * cos;
        if (vx < minX) minX = vx;
        if (vy < minY) minY = vy;
        if (vx > maxX) maxX = vx;
        if (vy > maxY) maxY = vy;
      }
      return { minX, minY, maxX, maxY };
    }

    const cos = Math.abs(Math.cos(angle));
    const sin = Math.abs(Math.sin(angle));
    const hw = (collider.width / 2) * cos + (collider.height / 2) * sin;
    const hh = (collider.width / 2) * sin + (collider.height / 2) * cos;
    return { minX: x - hw, minY: y - hh, maxX: x + hw, maxY: y + hh };
  }

  private drawCollisionDebug(collisionSystem: CollisionSystem): void {
    if (EngineConfig.debug.showContacts) {
      this.ctx.save();
      this.ctx.strokeStyle = "#ff5b7c";
      this.ctx.lineWidth = 2;
      for (const point of collisionSystem.getDebugContacts()) {
        this.ctx.beginPath();
        this.ctx.moveTo(point.x - 5, point.y);
        this.ctx.lineTo(point.x + 5, point.y);
        this.ctx.moveTo(point.x, point.y - 5);
        this.ctx.lineTo(point.x, point.y + 5);
        this.ctx.stroke();
      }
      this.ctx.restore();
    }

    if (EngineConfig.debug.showNormals) {
      this.ctx.save();
      this.ctx.strokeStyle = "#ffd166";
      this.ctx.lineWidth = 1.5;
      for (const item of collisionSystem.getDebugNormals()) {
        this.ctx.beginPath();
        this.ctx.moveTo(item.point.x, item.point.y);
        this.ctx.lineTo(item.point.x + item.normal.x * 28, item.point.y + item.normal.y * 28);
        this.ctx.stroke();
      }
      this.ctx.restore();
    }
  }

  private drawGrid(): void {
    const size = 128;
    this.ctx.save();
    this.ctx.strokeStyle = "rgba(255,255,255,0.06)";
    this.ctx.lineWidth = 1;
    for (let x = 0; x <= this.cssWidth; x += size) {
      this.ctx.beginPath();
      this.ctx.moveTo(x, 0);
      this.ctx.lineTo(x, this.cssHeight);
      this.ctx.stroke();
    }
    for (let y = 0; y <= this.cssHeight; y += size) {
      this.ctx.beginPath();
      this.ctx.moveTo(0, y);
      this.ctx.lineTo(this.cssWidth, y);
      this.ctx.stroke();
    }
    this.ctx.restore();
  }

  private roundRect(x: number, y: number, width: number, height: number, radius: number): void {
    this.ctx.beginPath();
    this.ctx.moveTo(x + radius, y);
    this.ctx.lineTo(x + width - radius, y);
    this.ctx.quadraticCurveTo(x + width, y, x + width, y + radius);
    this.ctx.lineTo(x + width, y + height - radius);
    this.ctx.quadraticCurveTo(x + width, y + height, x + width - radius, y + height);
    this.ctx.lineTo(x + radius, y + height);
    this.ctx.quadraticCurveTo(x, y + height, x, y + height - radius);
    this.ctx.lineTo(x, y + radius);
    this.ctx.quadraticCurveTo(x, y, x + radius, y);
    this.ctx.closePath();
  }
}
