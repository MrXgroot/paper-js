import { World } from "../src/ecs/World";
import { Transform } from "../src/components/Transform";
import { Physics } from "../src/components/Physics";
import { Collider, ColliderShape } from "../src/components/Collider";
import { Vector2D } from "../src/core/Vector2D";
import { PhysicsSystem, computeColliderInertia } from "../src/systems/PhysicsSystem";
import { CollisionSystem } from "../src/systems/CollisionSystem";
import { EngineConfig } from "../src/utils/EngineConfig";

interface SpawnOpts {
  x: number;
  y: number;
  width: number;
  height: number;
  isStatic?: boolean;
  bounce?: number;
  friction?: number;
  shape?: ColliderShape;
  angle?: number;
  velocity?: Vector2D;
}

function addBody(world: World, opts: SpawnOpts): number {
  const id = world.createEntity();
  const isStatic = opts.isStatic ?? false;
  const mass = isStatic ? 0 : Math.max(0.2, (opts.width * opts.height) / 1400);
  const invMass = mass === 0 ? 0 : 1 / mass;
  const collider = new Collider(
    opts.width,
    opts.height,
    isStatic,
    opts.bounce ?? 0.3,
    opts.friction ?? 0.5,
    opts.shape ?? "box",
  );
  const physics = new Physics(opts.velocity ?? new Vector2D(0, 0), new Vector2D(0, 0), mass, invMass);
  physics.setInertia(computeColliderInertia(mass, collider));

  world.addComponent(id, new Transform(new Vector2D(opts.x, opts.y), opts.angle ?? 0));
  world.addComponent(id, physics);
  world.addComponent(id, collider);
  return id;
}

function stepWorld(world: World, physics: PhysicsSystem, collision: CollisionSystem, dt: number): void {
  physics.integrateVelocities(world, dt);
  collision.update(world, dt);
  physics.integratePositions(world, dt);
  physics.updateSleep(world, dt, collision.getActivePairs());
}

function assertFinite(world: World, label: string): void {
  for (const id of world.query("transform", "physics")) {
    const t = world.getComponent<Transform>(id, "transform")!;
    const p = world.getComponent<Physics>(id, "physics")!;
    const vals = [t.position.x, t.position.y, t.angle, p.velocity.x, p.velocity.y, p.angularVelocity];
    for (const v of vals) {
      if (!Number.isFinite(v)) {
        throw new Error(`Non-finite value (${v}) detected on entity ${id} in ${label}`);
      }
    }
  }
}

function runBoxStackTest(): void {
  const world = new World();
  const physics = new PhysicsSystem();
  const collision = new CollisionSystem(physics);
  const dt = EngineConfig.simulation.fixedDt;

  // Static floor at y = 600 (top surface at y = 560)
  const floorId = addBody(world, { x: 400, y: 600, width: 800, height: 80, isStatic: true, friction: 0.7, bounce: 0.2 });

  const boxIds: number[] = [];
  const boxSize = 40;
  for (let i = 0; i < 10; i++) {
    const y = 560 - boxSize * 0.5 - i * (boxSize + 0.5);
    boxIds.push(addBody(world, { x: 400, y, width: boxSize, height: boxSize, friction: 0.65, bounce: 0.25 }));
  }

  let floorContactCount = 0;
  let maxDepthWhileSettling = 0;
  let maxDepthAfterSettle = 0;
  const minYLast60 = new Array<number>(10).fill(Infinity);
  const maxYLast60 = new Array<number>(10).fill(-Infinity);

  for (let frame = 0; frame < 600; frame++) {
    stepWorld(world, physics, collision, dt);
    assertFinite(world, `box-stack frame ${frame}`);

    if (frame === 10) {
      const floorKey = `${Math.min(floorId, boxIds[0])}-${Math.max(floorId, boxIds[0])}`;
      floorContactCount = collision.getLastManifolds().get(floorKey)?.contacts.length ?? 0;
    }

    for (const m of collision.getLastManifolds().values()) {
      if (frame >= 60 && m.depth > maxDepthWhileSettling) maxDepthWhileSettling = m.depth;
      if (frame >= 540 && m.depth > maxDepthAfterSettle) maxDepthAfterSettle = m.depth;
    }

    if (frame >= 540) {
      for (let i = 0; i < boxIds.length; i++) {
        const t = world.getComponent<Transform>(boxIds[i], "transform")!;
        if (t.position.y < minYLast60[i]) minYLast60[i] = t.position.y;
        if (t.position.y > maxYLast60[i]) maxYLast60[i] = t.position.y;
      }
    }
  }

  let awakeCount = 0;
  let maxStackPenetration = 0;
  const floorTop = 560;
  const b0Y = world.getComponent<Transform>(boxIds[0], "transform")!.position.y;
  maxStackPenetration = Math.max(maxStackPenetration, b0Y + boxSize / 2 - floorTop);
  for (let i = 0; i < boxIds.length - 1; i++) {
    const lowerY = world.getComponent<Transform>(boxIds[i], "transform")!.position.y;
    const upperY = world.getComponent<Transform>(boxIds[i + 1], "transform")!.position.y;
    const pairDepth = upperY + boxSize / 2 - (lowerY - boxSize / 2);
    if (pairDepth > maxStackPenetration) maxStackPenetration = pairDepth;
  }
  for (const id of boxIds) {
    const p = world.getComponent<Physics>(id, "physics")!;
    if (!p.isSleeping) awakeCount++;
  }

  const maxYJitter = boxIds.reduce((acc, _, i) => Math.max(acc, maxYLast60[i] - minYLast60[i]), 0);
  const floorPhysics = world.getComponent<Physics>(floorId, "physics")!;

  console.log("=== 10-Box Stack Test (600 frames) ===");
  console.log(`Floor box contact points (frame 10): ${floorContactCount}`);
  console.log(`Awake dynamic boxes at frame 600: ${awakeCount} / ${boxIds.length}`);
  console.log(`Static floor isSleeping flag: ${floorPhysics.isSleeping}`);
  console.log(`Max penetration depth (settled stack): ${maxStackPenetration.toFixed(4)} px (solver max: ${maxDepthAfterSettle.toFixed(4)} px)`);
  console.log(`Max Y-jitter (frames 540-599): ${maxYJitter.toFixed(6)} px`);

  if (floorContactCount !== 2) {
    throw new Error(`Expected 2 stable contact points on flat resting box, got ${floorContactCount}`);
  }
  if (awakeCount !== 0) {
    throw new Error(`Expected all 10 boxes to sleep by frame 600, awakeCount=${awakeCount}`);
  }
  if (floorPhysics.isSleeping) {
    throw new Error("Static floor should never be marked as sleeping");
  }
  if (maxYJitter > 0.05) {
    throw new Error(`Excessive Y-jitter after settling: ${maxYJitter}`);
  }

  // Verify wake propagation when a projectile strikes the sleeping stack
  addBody(world, {
    x: 260,
    y: 520,
    width: 30,
    height: 30,
    shape: "circle",
    velocity: new Vector2D(600, 0),
  });
  for (let frame = 0; frame < 30; frame++) {
    stepWorld(world, physics, collision, dt);
    assertFinite(world, `stack-wake frame ${frame}`);
  }
  let wokenBoxes = 0;
  for (const id of boxIds) {
    if (!world.getComponent<Physics>(id, "physics")!.isSleeping) wokenBoxes++;
  }
  console.log(`Boxes woken by projectile impact: ${wokenBoxes} / ${boxIds.length}`);
  if (wokenBoxes === 0) {
    throw new Error("Sleeping stack failed to wake on impact");
  }
}

function runCircleOnRampTest(): void {
  const world = new World();
  const physics = new PhysicsSystem();
  const collision = new CollisionSystem(physics);
  const dt = EngineConfig.simulation.fixedDt;

  // Angled ramp + flat catch floor
  addBody(world, { x: 300, y: 260, width: 420, height: 24, isStatic: true, angle: 0.3, friction: 0.4, bounce: 0.1 });
  addBody(world, { x: 600, y: 520, width: 1200, height: 60, isStatic: true, friction: 0.85, bounce: 0.1 });

  const ballId = addBody(world, {
    x: 160,
    y: 120,
    width: 36,
    height: 36,
    shape: "circle",
    friction: 0.45,
    bounce: 0.35,
  });

  const ballT = world.getComponent<Transform>(ballId, "transform")!;
  const ballP = world.getComponent<Physics>(ballId, "physics")!;
  const startX = ballT.position.x;

  for (let frame = 0; frame < 600; frame++) {
    stepWorld(world, physics, collision, dt);
    assertFinite(world, `circle-ramp frame ${frame}`);
  }

  console.log("\n=== Circle-on-Ramp Test (600 frames) ===");
  console.log(`Start X: ${startX.toFixed(2)}, End X: ${ballT.position.x.toFixed(2)}, End Y: ${ballT.position.y.toFixed(2)}`);
  console.log(`Ball angle rotated: ${ballT.angle.toFixed(3)} rad`);
  console.log(`Ball final speed: ${ballP.velocity.length().toFixed(4)} px/s, sleeping: ${ballP.isSleeping}`);

  if (ballT.position.x <= startX + 100) {
    throw new Error(`Circle failed to roll down the ramp (endX=${ballT.position.x})`);
  }
  if (ballT.position.y > 500) {
    throw new Error(`Circle tunneled through floor (endY=${ballT.position.y})`);
  }
  if (Math.abs(ballT.angle) < 0.5) {
    throw new Error(`Circle did not roll (angle=${ballT.angle})`);
  }
}

runBoxStackTest();
runCircleOnRampTest();
console.log("\nALL PHYSICS VERIFICATION CHECKS PASSED.");
