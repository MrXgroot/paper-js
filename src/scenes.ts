import { Entity, World } from "./ecs/World";
import { Vector2D } from "./core/Vector2D";
import { Collider, ColliderShape } from "./components/Collider";
import { Transform } from "./components/Transform";
import { Physics } from "./components/Physics";
import { SplashParticle } from "./systems/RenderSystem";
import { PhysicsSystem } from "./systems/PhysicsSystem";
import { EngineConfig } from "./utils/EngineConfig";

export type SceneId = "ocean" | "box-stack" | "dominos" | "plinko" | "sandbox" | "stress";

export interface BodyOptions {
  x: number;
  y: number;
  width: number;
  height: number;
  color: string;
  isStatic?: boolean;
  bounce?: number;
  friction?: number;
  shape?: ColliderShape;
  angle?: number;
  velocity?: Vector2D;
  vertices?: Vector2D[];
  density?: number;
}

export type BodySpawner = (options: BodyOptions) => Entity;

export interface OceanContext {
  time: number;
  baseY: number;
  densities: Map<Entity, number>;
  submergedMap: Map<Entity, boolean>;
  splashes: SplashParticle[];
}

export function waveHeightAt(x: number, time: number, baseY: number): number {
  return (
    baseY +
    Math.sin(x * 0.012 + time * 2.1) * 14 +
    Math.sin(x * 0.027 - time * 1.35) * 7 +
    Math.cos(x * 0.006 + time * 0.85) * 9
  );
}

export function buildScene(
  scene: SceneId,
  width: number,
  height: number,
  spawnBody: BodySpawner,
  ocean: OceanContext,
): void {
  ocean.densities.clear();
  ocean.submergedMap.clear();
  ocean.splashes = [];
  ocean.time = 0;
  ocean.baseY = height * 0.56;

  switch (scene) {
    case "ocean":
      createOceanScene(width, height, spawnBody, ocean);
      break;
    case "box-stack":
      createBoxStackScene(width, height, spawnBody);
      break;
    case "dominos":
      createDominoScene(width, height, spawnBody);
      break;
    case "plinko":
      createPlinkoScene(width, height, spawnBody);
      break;
    case "stress":
      createStressScene(width, height, spawnBody);
      break;
    default:
      createSandboxScene(width, height, spawnBody);
      break;
  }
}

export function stepOceanPhysics(
  world: World,
  physicsSystem: PhysicsSystem,
  ocean: OceanContext,
  dt: number,
): void {
  ocean.time += dt;

  // Update splash droplets
  for (let i = ocean.splashes.length - 1; i >= 0; i--) {
    const p = ocean.splashes[i];
    p.vy += EngineConfig.physics.gravityY * 0.65 * dt;
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    p.life -= dt;
    if (p.life <= 0) {
      ocean.splashes.splice(i, 1);
    }
  }

  const gravityY = EngineConfig.physics.gravityY;
  const entities = world.query("transform", "collider", "physics");

  for (const entity of entities) {
    const collider = world.getComponent<Collider>(entity, "collider")!;
    if (collider.isStatic) continue;

    const transform = world.getComponent<Transform>(entity, "transform")!;
    const physics = world.getComponent<Physics>(entity, "physics")!;
    if (physics.invMass === 0) continue;

    const halfHeight = collider.shape === "circle" ? collider.width * 0.5 : collider.height * 0.5;
    const waveY = waveHeightAt(transform.position.x, ocean.time, ocean.baseY);
    const bottomY = transform.position.y + halfHeight;
    const density = ocean.densities.get(entity) ?? 0.62;

    if (bottomY > waveY) {
      const depth = bottomY - waveY;
      const submerged = Math.min(1, Math.max(0, depth / Math.max(halfHeight * 2, 1)));

      // Wake bodies riding the wave surface so they bob with the animated waves
      if (submerged < 0.98 && physics.isSleeping) {
        physicsSystem.wake(world, entity);
      }

      const wasSubmerged = ocean.submergedMap.get(entity) ?? false;
      if (!wasSubmerged && physics.velocity.y > 70) {
        spawnSplashes(ocean, transform.position.x, waveY, physics.velocity.y);
      }
      ocean.submergedMap.set(entity, true);

      // Buoyant upward acceleration opposing gravity
      const buoyancyAccel = (-gravityY * submerged) / Math.max(density, 0.25);
      physics.acceleration.y += buoyancyAccel;

      // Gentle horizontal wave drift + slope-aligning torque
      const waveLeft = waveHeightAt(transform.position.x - 10, ocean.time, ocean.baseY);
      const waveRight = waveHeightAt(transform.position.x + 10, ocean.time, ocean.baseY);
      const slope = (waveRight - waveLeft) / 20;

      physics.acceleration.x += slope * 75 * submerged;
      if (collider.shape !== "circle") {
        const targetAngle = Math.atan(slope);
        const angleDiff = Math.atan2(Math.sin(targetAngle - transform.angle), Math.cos(targetAngle - transform.angle));
        physics.torque += angleDiff * 180 * submerged * physics.inertia;
      }

      // Viscous water drag
      const linearDrag = Math.exp(-3.4 * submerged * dt);
      const angularDrag = Math.exp(-4.2 * submerged * dt);
      physics.velocity.scale(linearDrag);
      physics.angularVelocity *= angularDrag;
    } else {
      ocean.submergedMap.set(entity, false);
    }
  }
}

function spawnSplashes(ocean: OceanContext, x: number, y: number, impactVy: number): void {
  const count = Math.min(10, Math.max(4, Math.floor(impactVy / 65)));
  const speedScale = Math.min(1.6, impactVy / 240);
  for (let i = 0; i < count; i++) {
    if (ocean.splashes.length > 140) break;
    const spread = (Math.random() - 0.5) * 2;
    const maxLife = 0.35 + Math.random() * 0.3;
    ocean.splashes.push({
      x: x + spread * 12,
      y: y - 2,
      vx: spread * (70 + Math.random() * 80) * speedScale,
      vy: -(95 + Math.random() * 140) * speedScale,
      life: maxLife,
      maxLife,
      radius: 2 + Math.random() * 2.5,
    });
  }
}

function createOceanScene(w: number, h: number, spawnBody: BodySpawner, ocean: OceanContext): void {
  // Left launch ramp & right seabed shelf
  spawnBody({ x: w * 0.14, y: h * 0.34, width: Math.min(240, w * 0.22), height: 18, color: "#334155", isStatic: true, angle: 0.24, friction: 0.3, bounce: 0.2 });
  spawnBody({ x: w * 0.82, y: h * 0.78, width: Math.min(220, w * 0.2), height: 18, color: "#334155", isStatic: true, angle: -0.14, friction: 0.6, bounce: 0.1 });

  // Floating crates & buoyant balls
  const crateColors = ["#fbbf24", "#f59e0b", "#fb923c", "#38bdf8", "#34d399"];
  for (let i = 0; i < 12; i++) {
    const isCircle = i % 3 === 0;
    const size = 28 + (i % 4) * 8;
    const id = spawnBody({
      x: w * 0.22 + i * ((w * 0.58) / 12),
      y: h * 0.24 + (i % 3) * 44,
      width: size,
      height: size,
      color: crateColors[i % crateColors.length],
      shape: isCircle ? "circle" : "box",
      bounce: 0.25,
      friction: 0.45,
      angle: (i % 5) * 0.12,
    });
    ocean.densities.set(id, isCircle ? 0.42 : 0.52 + (i % 3) * 0.08);
  }

  // Rolling objects on left launch ramp
  for (let i = 0; i < 3; i++) {
    const id = spawnBody({
      x: w * 0.08 + i * 38,
      y: h * 0.22 - i * 18,
      width: 28,
      height: 28,
      color: "#60a5fa",
      shape: "circle",
      bounce: 0.35,
      friction: 0.35,
    });
    ocean.densities.set(id, 0.48);
  }

  // Dense stones that sink to the seabed
  for (let i = 0; i < 3; i++) {
    const id = spawnBody({
      x: w * 0.45 + i * 90,
      y: h * 0.16,
      width: 30,
      height: 30,
      color: "#94a3b8",
      shape: "circle",
      bounce: 0.15,
      friction: 0.65,
    });
    ocean.densities.set(id, 1.85);
  }
}

function createBoxStackScene(w: number, h: number, spawnBody: BodySpawner): void {
  const boxSize = 40;
  const floorTop = h;

  // Main 10-box vertical stack
  const stackX = w * 0.64;
  for (let i = 0; i < 10; i++) {
    spawnBody({
      x: stackX,
      y: floorTop - boxSize * 0.5 - i * (boxSize + 0.5),
      width: boxSize,
      height: boxSize,
      color: `hsl(${205 + i * 8}, 78%, ${58 - i * 1.2}%)`,
      friction: 0.65,
      bounce: 0.15,
    });
  }

  // Secondary 5-box stack
  const stack2X = w * 0.78;
  for (let i = 0; i < 5; i++) {
    spawnBody({
      x: stack2X,
      y: floorTop - boxSize * 0.5 - i * (boxSize + 0.5),
      width: boxSize,
      height: boxSize,
      color: `hsl(${155 + i * 10}, 70%, 55%)`,
      friction: 0.65,
      bounce: 0.15,
    });
  }

  // Pedestal + ready-to-fling heavy ball
  spawnBody({ x: w * 0.24, y: floorTop - 60, width: 110, height: 18, color: "#334155", isStatic: true, friction: 0.7 });
  spawnBody({
    x: w * 0.24,
    y: floorTop - 96,
    width: 54,
    height: 54,
    color: "#ff5b7c",
    shape: "circle",
    bounce: 0.35,
    friction: 0.5,
  });
}

function createDominoScene(w: number, h: number, spawnBody: BodySpawner): void {
  // Raised upper tier
  const shelfWidth = Math.min(480, w * 0.52);
  const shelfX = w * 0.44;
  const shelfY = h * 0.48;
  spawnBody({ x: shelfX, y: shelfY, width: shelfWidth, height: 18, color: "#334155", isStatic: true, friction: 0.75 });

  // Starter mini-ramp on left end of upper tier
  const rampX = shelfX - shelfWidth * 0.5 - 55;
  spawnBody({ x: rampX, y: shelfY - 46, width: 130, height: 16, color: "#334155", isStatic: true, angle: 0.36, friction: 0.2 });
  spawnBody({
    x: rampX - 36,
    y: shelfY - 82,
    width: 28,
    height: 28,
    color: "#ff5b7c",
    shape: "circle",
    bounce: 0.3,
    friction: 0.3,
  });

  // Upper dominos
  const upperCount = Math.max(7, Math.floor((shelfWidth - 60) / 38));
  const upperStart = shelfX - shelfWidth * 0.5 + 42;
  for (let i = 0; i < upperCount; i++) {
    spawnBody({
      x: upperStart + i * 38,
      y: shelfY - 9 - 33,
      width: 12,
      height: 66,
      color: `hsl(${190 + i * 11}, 82%, 62%)`,
      friction: 0.65,
      bounce: 0.08,
    });
  }

  // Lower ground row of dominos
  const lowerStart = w * 0.16;
  const lowerCount = Math.min(18, Math.max(10, Math.floor((w * 0.7) / 40)));
  for (let i = 0; i < lowerCount; i++) {
    spawnBody({
      x: lowerStart + i * 40,
      y: h - 37,
      width: 12,
      height: 74,
      color: `hsl(${28 + i * 8}, 86%, 62%)`,
      friction: 0.65,
      bounce: 0.08,
      angle: i === 0 ? 0.06 : 0,
    });
  }
}

function createPlinkoScene(w: number, h: number, spawnBody: BodySpawner): void {
  const boardWidth = Math.min(680, w * 0.72);
  const leftX = (w - boardWidth) * 0.5;
  const rightX = leftX + boardWidth;

  // Funnel walls
  spawnBody({ x: leftX - 10, y: h * 0.5, width: 20, height: h * 0.9, color: "#334155", isStatic: true, friction: 0.2, bounce: 0.4 });
  spawnBody({ x: rightX + 10, y: h * 0.5, width: 20, height: h * 0.9, color: "#334155", isStatic: true, friction: 0.2, bounce: 0.4 });

  // Staggered circular pegs
  const rows = 8;
  const spacingX = boardWidth / 10;
  const startY = Math.max(130, h * 0.2);
  const spacingY = Math.min(58, (h * 0.55) / rows);

  for (let row = 0; row < rows; row++) {
    const cols = row % 2 === 0 ? 9 : 8;
    const offsetX = row % 2 === 0 ? spacingX : spacingX * 1.5;
    for (let col = 0; col < cols; col++) {
      spawnBody({
        x: leftX + offsetX + col * spacingX,
        y: startY + row * spacingY,
        width: 18,
        height: 18,
        color: "#64748b",
        isStatic: true,
        shape: "circle",
        bounce: 0.55,
        friction: 0.2,
      });
    }
  }

  // Bottom catch dividers
  const binHeight = Math.min(110, h * 0.16);
  for (let i = 1; i < 8; i++) {
    spawnBody({
      x: leftX + (boardWidth / 8) * i,
      y: h - binHeight * 0.5,
      width: 10,
      height: binHeight,
      color: "#334155",
      isStatic: true,
      friction: 0.4,
      bounce: 0.2,
    });
  }

  // Cascading Plinko balls
  for (let i = 0; i < 28; i++) {
    const col = i % 7;
    const tier = Math.floor(i / 7);
    spawnBody({
      x: w * 0.5 + (col - 3) * 34 + (Math.random() - 0.5) * 14,
      y: 64 + tier * 26,
      width: 22,
      height: 22,
      color: `hsl(${180 + i * 7}, 84%, 64%)`,
      shape: "circle",
      bounce: 0.62,
      friction: 0.18,
    });
  }
}

function createSandboxScene(w: number, h: number, spawnBody: BodySpawner): void {
  spawnBody({ x: w * 0.28, y: h * 0.56, width: Math.min(300, w * 0.24), height: 20, color: "#334155", isStatic: true, angle: 0.22 });
  spawnBody({ x: w * 0.72, y: h * 0.44, width: Math.min(280, w * 0.22), height: 20, color: "#334155", isStatic: true, angle: -0.22 });
  spawnBody({ x: w * 0.5, y: h * 0.72, width: 52, height: 52, color: "#475569", isStatic: true, shape: "circle", bounce: 0.5 });

  for (let i = 0; i < 36; i++) {
    const isCircle = i % 3 === 0;
    const size = 24 + Math.random() * 20;
    spawnBody({
      x: w * 0.18 + Math.random() * (w * 0.64),
      y: 70 + Math.random() * 180,
      width: size,
      height: size,
      color: `hsl(${185 + Math.random() * 155}, 74%, 62%)`,
      shape: isCircle ? "circle" : "box",
      friction: EngineConfig.physics.friction,
      bounce: EngineConfig.physics.bounce,
      angle: Math.random() * Math.PI,
    });
  }
}

function createStressScene(w: number, h: number, spawnBody: BodySpawner): void {
  const columns = Math.floor(Math.min(18, (w * 0.7) / 34));
  const rows = Math.floor(Math.min(12, (h * 0.6) / 32));
  const startX = w / 2 - ((columns - 1) * 32) / 2;

  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < columns; x++) {
      spawnBody({
        x: startX + x * 32,
        y: 80 + y * 30,
        width: 24,
        height: 24,
        color: `hsl(${205 + y * 8}, 74%, 60%)`,
        friction: 0.6,
        bounce: 0.05,
      });
    }
  }
}
