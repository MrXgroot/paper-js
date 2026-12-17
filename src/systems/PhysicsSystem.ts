import { World } from "../ecs/World";
import { Transform } from "../components/Transform";
import { Physics } from "../components/Physics";
import { Collider } from "../components/Collider";
import { EngineConfig } from "../utils/EngineConfig";

export function computeColliderInertia(mass: number, collider: Collider): number {
  if (collider.isStatic || mass <= 0 || !Number.isFinite(mass)) return 0;

  if (collider.shape === "circle") {
    const radius = collider.width / 2;
    return 0.5 * mass * radius * radius;
  }

  if (collider.vertices.length >= 3) {
    // Polygon moment of inertia around origin/centroid using triangle fan decomposition
    let areaSum = 0;
    let inertiaSum = 0;
    const verts = collider.vertices;
    for (let i = 0; i < verts.length; i++) {
      const p1 = verts[i];
      const p2 = verts[(i + 1) % verts.length];
      const cross = Math.abs(p1.x * p2.y - p1.y * p2.x);
      const term = p1.x * p1.x + p1.y * p1.y + p1.x * p2.x + p1.y * p2.y + p2.x * p2.x + p2.y * p2.y;
      areaSum += cross;
      inertiaSum += cross * term;
    }
    if (areaSum > 1e-6) {
      return (mass / 6) * (inertiaSum / areaSum);
    }
  }

  return (mass * (collider.width * collider.width + collider.height * collider.height)) / 12;
}

export class PhysicsSystem {
  private readonly sleepingEntities = new Set<number>();

  reset(): void {
    this.sleepingEntities.clear();
  }

  isSleeping(entityId: number): boolean {
    return this.sleepingEntities.has(entityId);
  }

  wake(world: World, entityId: number): void {
    this.sleepingEntities.delete(entityId);

    const physics = world.getComponent<Physics>(entityId, "physics");
    if (physics) {
      physics.wakeUp();
    }
  }

  /**
   * Integrates forces/gravity and damping into velocities before collision resolution.
   */
  integrateVelocities(world: World, dt: number): void {
    const entities = world.query("transform", "collider", "physics");
    const config = EngineConfig.physics;
    const linearDamping = Math.pow(config.linearDamping, dt * 60);
    const angularDamping = Math.pow(config.angularDamping, dt * 60);

    for (const entity of entities) {
      const transform = world.getComponent<Transform>(entity, "transform")!;
      const physics = world.getComponent<Physics>(entity, "physics")!;
      const collider = world.getComponent<Collider>(entity, "collider")!;

      transform.syncPrevious();

      if (collider.isStatic || physics.invMass === 0) {
        physics.velocity.set(0, 0);
        physics.angularVelocity = 0;
        physics.acceleration.set(0, 0);
        physics.torque = 0;
        physics.isSleeping = false;
        physics.sleepTimer = 0;
        physics.setInertia(0);
        this.sleepingEntities.delete(entity);
        continue;
      }

      if (physics.invInertia === 0) {
        const mass = 1 / physics.invMass;
        physics.setInertia(computeColliderInertia(mass, collider));
      }

      if (physics.isSleeping) {
        this.sleepingEntities.add(entity);
        physics.velocity.set(0, 0);
        physics.angularVelocity = 0;
        physics.acceleration.set(0, 0);
        physics.torque = 0;
        continue;
      }

      this.sleepingEntities.delete(entity);

      physics.velocity.x += (config.gravityX * physics.gravityScale + physics.acceleration.x) * dt;
      physics.velocity.y += (config.gravityY * physics.gravityScale + physics.acceleration.y) * dt;
      physics.angularVelocity += physics.torque * physics.invInertia * dt;

      physics.velocity.scale(linearDamping);
      physics.angularVelocity *= angularDamping;

      physics.acceleration.set(0, 0);
      physics.torque = 0;
    }

    this.pruneDeadEntities(entities);
  }

  /**
   * Integrates post-solver velocities into transforms.
   */
  integratePositions(world: World, dt: number): void {
    const entities = world.query("transform", "collider", "physics");

    for (const entity of entities) {
      const transform = world.getComponent<Transform>(entity, "transform")!;
      const physics = world.getComponent<Physics>(entity, "physics")!;
      const collider = world.getComponent<Collider>(entity, "collider")!;

      if (collider.isStatic || physics.invMass === 0 || physics.isSleeping) continue;

      transform.position.x += physics.velocity.x * dt;
      transform.position.y += physics.velocity.y * dt;
      transform.angle += physics.angularVelocity * dt;
    }
  }

  /**
   * Evaluates sleep thresholds using post-collision velocities and contact islands
   * so stacked bodies only sleep once the entire connected island has settled.
   */
  updateSleep(world: World, dt: number, contactPairs: ReadonlyArray<[number, number]> = []): void {
    const entities = world.query("transform", "collider", "physics");
    const linearLimitSq = EngineConfig.physics.sleepLinearThreshold * EngineConfig.physics.sleepLinearThreshold;
    const angularLimit = EngineConfig.physics.sleepAngularThreshold;
    const timeThreshold = EngineConfig.physics.sleepTimeThreshold;

    const dynamicEntities: number[] = [];
    const physicsMap = new Map<number, Physics>();

    for (const entity of entities) {
      const physics = world.getComponent<Physics>(entity, "physics")!;
      const collider = world.getComponent<Collider>(entity, "collider")!;

      if (collider.isStatic || physics.invMass === 0) {
        physics.isSleeping = false;
        physics.sleepTimer = 0;
        this.sleepingEntities.delete(entity);
        continue;
      }

      physicsMap.set(entity, physics);
      if (physics.isSleeping) {
        this.sleepingEntities.add(entity);
        continue;
      }

      dynamicEntities.push(entity);

      const linearSpeedSq = physics.velocity.lengthSq();
      const angularSpeed = Math.abs(physics.angularVelocity);

      if (linearSpeedSq <= linearLimitSq && angularSpeed <= angularLimit) {
        physics.sleepTimer += dt;
      } else {
        physics.sleepTimer = 0;
      }
    }

    if (dynamicEntities.length === 0) return;

    // Union-Find over dynamic bodies connected by active contacts
    const parent = new Map<number, number>();
    for (const id of dynamicEntities) parent.set(id, id);

    const find = (x: number): number => {
      let root = x;
      while (parent.get(root) !== root) root = parent.get(root)!;
      let curr = x;
      while (curr !== root) {
        const next = parent.get(curr)!;
        parent.set(curr, root);
        curr = next;
      }
      return root;
    };

    for (const [a, b] of contactPairs) {
      if (!parent.has(a) || !parent.has(b)) continue;
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent.set(rb, ra);
    }

    const islands = new Map<number, number[]>();
    for (const id of dynamicEntities) {
      const root = find(id);
      let list = islands.get(root);
      if (!list) {
        list = [];
        islands.set(root, list);
      }
      list.push(id);
    }

    for (const members of islands.values()) {
      let allCalm = true;
      for (const id of members) {
        if (physicsMap.get(id)!.sleepTimer < timeThreshold) {
          allCalm = false;
          break;
        }
      }
      if (!allCalm) continue;

      for (const id of members) {
        const physics = physicsMap.get(id)!;
        physics.isSleeping = true;
        physics.velocity.set(0, 0);
        physics.angularVelocity = 0;
        this.sleepingEntities.add(id);
      }
    }
  }

  /**
   * Standalone step convenience method.
   */
  update(world: World, dt: number): void {
    this.integrateVelocities(world, dt);
    this.integratePositions(world, dt);
    this.updateSleep(world, dt);
  }

  private pruneDeadEntities(liveEntities: number[]): void {
    if (this.sleepingEntities.size === 0) return;
    const liveSet = new Set(liveEntities);
    for (const id of this.sleepingEntities) {
      if (!liveSet.has(id)) this.sleepingEntities.delete(id);
    }
  }
}
