import { World, Entity } from "./ecs/World";
import { RenderSystem, BlastRing } from "./systems/RenderSystem";
import { PhysicsSystem, computeColliderInertia } from "./systems/PhysicsSystem";
import { Transform } from "./components/Transform";
import { Sprite } from "./components/Sprite";
import { Physics } from "./components/Physics";
import { Vector2D } from "./core/Vector2D";
import { CollisionSystem } from "./systems/CollisionSystem";
import { Collider } from "./components/Collider";
import { EngineConfig } from "./utils/EngineConfig";
import { initializeUI, PlaygroundStats } from "./ui";
import { InputSystem, ToolMode } from "./systems/InputSystem";
import { BodyOptions, OceanContext, SceneId, buildScene, stepOceanPhysics, waveHeightAt } from "./scenes";

const WALL_THICKNESS = 80;

const canvas = document.getElementById("game") as HTMLCanvasElement;
const world = new World();
const renderer = new RenderSystem(canvas);
const physics = new PhysicsSystem();
const collision = new CollisionSystem(physics);

const oceanContext: OceanContext = {
  time: 0,
  baseY: renderer.height * 0.56,
  densities: new Map(),
  submergedMap: new Map(),
  splashes: [],
};

const blasts: BlastRing[] = [];
let wallEntities: Set<Entity> = new Set();
let boundaryWalls: { floor: Entity; left: Entity; right: Entity } | null = null;

const input = new InputSystem(canvas, physics, {
  onSpawnBox: (x, y, width, height) => {
    const id = createBody({
      x,
      y,
      width,
      height,
      color: randomPaletteColor(),
      shape: "box",
      bounce: EngineConfig.physics.bounce,
      friction: EngineConfig.physics.friction,
    });
    if (EngineConfig.world.scene === "ocean") {
      oceanContext.densities.set(id, 0.55);
    }
  },
  onSpawnCircle: (x, y, radius) => {
    const size = radius * 2;
    const id = createBody({
      x,
      y,
      width: size,
      height: size,
      color: randomPaletteColor(),
      shape: "circle",
      bounce: EngineConfig.physics.bounce,
      friction: EngineConfig.physics.friction,
    });
    if (EngineConfig.world.scene === "ocean") {
      oceanContext.densities.set(id, 0.46);
    }
  },
  onSpawnRamp: (x1, y1, x2, y2) => {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const length = Math.max(40, Math.hypot(dx, dy));
    createBody({
      x: (x1 + x2) * 0.5,
      y: (y1 + y2) * 0.5,
      width: length,
      height: 18,
      color: "#334155",
      isStatic: true,
      angle: Math.atan2(dy, dx),
      friction: 0.55,
      bounce: 0.15,
    });
  },
  onBlast: (x, y, maxRadius) => {
    blasts.push({ x, y, maxRadius, age: 0, duration: 0.42 });
  },
  onToolChange: (mode: ToolMode) => {
    ui.setActiveTool(mode);
  },
});

let lastTime = performance.now();
let accumulator = 0;
let animationId = 0;
let fps = 60;
let framesThisSecond = 0;
let fpsTimer = performance.now();
let stepsLastFrame = 0;

function randomPaletteColor(): string {
  const palette = ["#60a5fa", "#34d399", "#fbbf24", "#fb923c", "#f472b6", "#a78bfa", "#38bdf8"];
  return palette[Math.floor(Math.random() * palette.length)];
}

function createBody(options: BodyOptions): Entity {
  const entity = world.createEntity();
  const isStatic = options.isStatic ?? false;
  const mass = isStatic ? 0 : Math.max(0.2, (options.width * options.height) / 1400);
  const invMass = mass === 0 ? 0 : 1 / mass;
  const collider = new Collider(
    options.width,
    options.height,
    isStatic,
    options.bounce ?? EngineConfig.physics.bounce,
    options.friction ?? EngineConfig.physics.friction,
    options.shape ?? "box",
    options.vertices ?? [],
  );
  const inertia = computeColliderInertia(mass, collider);
  const physicsComponent = new Physics(options.velocity ?? new Vector2D(0, 0), new Vector2D(0, 0), mass, invMass);
  physicsComponent.setInertia(inertia);

  world.addComponent(entity, new Transform(new Vector2D(options.x, options.y), options.angle ?? 0));
  world.addComponent(entity, new Sprite(options.width, options.height, options.color));
  world.addComponent(entity, physicsComponent);
  world.addComponent(entity, collider);

  if (options.density !== undefined) {
    oceanContext.densities.set(entity, options.density);
  }

  return entity;
}

function createEnvironment(): void {
  const w = renderer.width;
  const h = renderer.height;

  const floor = createBody({
    x: w / 2,
    y: h + WALL_THICKNESS / 2,
    width: w * 2,
    height: WALL_THICKNESS,
    color: "#1e293b",
    isStatic: true,
    friction: 0.8,
    bounce: 0.15,
  });
  const left = createBody({
    x: -WALL_THICKNESS / 2,
    y: h / 2,
    width: WALL_THICKNESS,
    height: h * 2,
    color: "#1e293b",
    isStatic: true,
    friction: 0.8,
    bounce: 0.15,
  });
  const right = createBody({
    x: w + WALL_THICKNESS / 2,
    y: h / 2,
    width: WALL_THICKNESS,
    height: h * 2,
    color: "#1e293b",
    isStatic: true,
    friction: 0.8,
    bounce: 0.15,
  });

  boundaryWalls = { floor, left, right };
  wallEntities = new Set([floor, left, right]);
}

function updateEnvironmentOnResize(): void {
  renderer.resize();
  oceanContext.baseY = renderer.height * 0.56;
  if (!boundaryWalls) return;

  const w = renderer.width;
  const h = renderer.height;

  const updateWall = (entity: Entity, x: number, y: number, width: number, height: number) => {
    const t = world.getComponent<Transform>(entity, "transform");
    const c = world.getComponent<Collider>(entity, "collider");
    const s = world.getComponent<Sprite>(entity, "sprite");
    if (t) {
      t.position.set(x, y);
      t.syncPrevious();
    }
    if (c) {
      c.width = width;
      c.height = height;
    }
    if (s) {
      s.width = width;
      s.height = height;
    }
  };

  updateWall(boundaryWalls.floor, w / 2, h + WALL_THICKNESS / 2, w * 2, WALL_THICKNESS);
  updateWall(boundaryWalls.left, -WALL_THICKNESS / 2, h / 2, WALL_THICKNESS, h * 2);
  updateWall(boundaryWalls.right, w + WALL_THICKNESS / 2, h / 2, WALL_THICKNESS, h * 2);

  for (const entity of world.query("collider", "physics")) {
    const collider = world.getComponent<Collider>(entity, "collider")!;
    if (!collider.isStatic) {
      physics.wake(world, entity);
    }
  }
}

function loadScene(scene: SceneId = EngineConfig.world.scene as SceneId): void {
  EngineConfig.world.scene = scene;
  renderer.resize();
  world.clear();
  physics.reset();
  collision.reset();
  blasts.length = 0;
  input.bindWorld(world);
  createEnvironment();

  buildScene(scene, renderer.width, renderer.height, createBody, oceanContext);
  ui.syncControls();
}

function clearBodies(): void {
  for (const entity of world.query("transform")) {
    if (!wallEntities.has(entity)) {
      world.destroyEntity(entity);
    }
  }
  oceanContext.densities.clear();
  oceanContext.submergedMap.clear();
  oceanContext.splashes = [];
  blasts.length = 0;
  collision.reset();
  physics.reset();
}

function applyLiveMaterials(): void {
  for (const entity of world.query("collider")) {
    const collider = world.getComponent<Collider>(entity, "collider")!;
    if (collider.isStatic) continue;
    collider.friction = EngineConfig.physics.friction;
    collider.bounce = EngineConfig.physics.bounce;
  }
}

function fixedStep(dt: number): void {
  if (EngineConfig.world.scene === "ocean") {
    stepOceanPhysics(world, physics, oceanContext, dt);
  }
  input.update(world, dt);
  physics.integrateVelocities(world, dt);
  collision.update(world, dt);
  physics.integratePositions(world, dt);
  physics.updateSleep(world, dt, collision.getActivePairs());
}

function loop(currentTime: number): void {
  const rawDelta = Math.min((currentTime - lastTime) / 1000, EngineConfig.simulation.maxFrameDt);
  lastTime = currentTime;
  stepsLastFrame = 0;

  for (let i = blasts.length - 1; i >= 0; i--) {
    blasts[i].age += rawDelta;
    if (blasts[i].age >= blasts[i].duration) blasts.splice(i, 1);
  }

  const fixedDt = EngineConfig.simulation.fixedDt;

  if (EngineConfig.simulation.paused) {
    if (EngineConfig.simulation.stepRequested) {
      fixedStep(fixedDt);
      EngineConfig.simulation.stepRequested = false;
      stepsLastFrame = 1;
    }
  } else {
    accumulator += rawDelta * EngineConfig.simulation.timeScale;
    while (accumulator >= fixedDt && stepsLastFrame < EngineConfig.simulation.maxStepsPerFrame) {
      fixedStep(fixedDt);
      accumulator -= fixedDt;
      stepsLastFrame++;
    }
    if (stepsLastFrame >= EngineConfig.simulation.maxStepsPerFrame) {
      accumulator = 0;
    }
  }

  const alpha = EngineConfig.simulation.paused ? 1 : Math.min(accumulator / fixedDt, 1);
  renderer.update(world, alpha, collision, {
    ocean: {
      active: EngineConfig.world.scene === "ocean",
      time: oceanContext.time,
      baseY: oceanContext.baseY,
      waveHeightAt: (x, t) => waveHeightAt(x, t, oceanContext.baseY),
      splashes: oceanContext.splashes,
    },
    grabVisual: input.getGrabVisual(world),
    toolPreview: input.getToolPreview(),
    blasts,
  });
  updateFrameStats(currentTime);
  animationId = requestAnimationFrame(loop);
}

function updateFrameStats(now: number): void {
  framesThisSecond++;
  if (now - fpsTimer >= 1000) {
    fps = Math.round((framesThisSecond * 1000) / (now - fpsTimer));
    framesThisSecond = 0;
    fpsTimer = now;
  }

  let awake = 0;
  let sleeping = 0;
  for (const entity of world.query("collider", "physics")) {
    const collider = world.getComponent<Collider>(entity, "collider")!;
    if (collider.isStatic) continue;
    const phys = world.getComponent<Physics>(entity, "physics")!;
    if (phys.isSleeping) sleeping++;
    else awake++;
  }

  const collisionStats = collision.getStats();
  const stats: PlaygroundStats = {
    fps,
    entities: world.entityCount(),
    awake,
    sleeping,
    collisions: collisionStats.collisions,
    paused: EngineConfig.simulation.paused,
  };
  ui.updateStats(stats);
}

const ui = initializeUI({
  onReload: () => {
    EngineConfig.physics.gravityY = 981;
    loadScene(EngineConfig.world.scene as SceneId);
  },
  onSceneChange: (scene) => {
    EngineConfig.physics.gravityY = 981;
    loadScene(scene as SceneId);
  },
  onToolChange: (tool) => {
    input.setMode(tool);
  },
  onPauseToggle: () => {
    EngineConfig.simulation.paused = !EngineConfig.simulation.paused;
  },
  onStep: () => {
    EngineConfig.simulation.paused = true;
    EngineConfig.simulation.stepRequested = true;
  },
  onClearBodies: () => clearBodies(),
  onMaterialChange: () => applyLiveMaterials(),
});

const onResize = () => updateEnvironmentOnResize();
window.addEventListener("resize", onResize);

loadScene("ocean");
animationId = requestAnimationFrame(loop);

// @ts-ignore
if (import.meta.hot) {
  // @ts-ignore
  import.meta.hot.dispose(() => {
    cancelAnimationFrame(animationId);
    window.removeEventListener("resize", onResize);
    input.dispose();
  });
}
