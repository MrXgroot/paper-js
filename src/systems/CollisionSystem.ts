import { World, Entity } from "../ecs/World";
import { Collider } from "../components/Collider";
import { Transform } from "../components/Transform";
import { Physics } from "../components/Physics";
import { Vector2D } from "../core/Vector2D";
import { SpatialGrid } from "../utils/SpatialGrid";
import { PhysicsSystem } from "./PhysicsSystem";
import { EngineConfig } from "../utils/EngineConfig";

const BAUMGARTE_FACTOR = 0.25;
const POSITION_ITERATIONS = 4;
const PENETRATION_SLOP = 0.05;
const MAX_POSITION_CORRECTION = 16;
const WARM_START_MATCH_DIST_SQ = 16;
const FACE_CLIP_TOLERANCE = 0.04;

interface ContactState {
  normalImpulse: number;
  tangentImpulse: number;
  restitutionBias: number;
  position: Vector2D;
}

interface PersistentContact {
  entityA: Entity;
  entityB: Entity;
  normal: Vector2D;
  depth: number;
  contacts: Vector2D[];
  contactStates: ContactState[];
  initialRelPos: Vector2D;
}

interface RawManifold {
  normal: Vector2D;
  depth: number;
  contacts: Vector2D[];
}

interface PolygonEdge {
  v1: Vector2D;
  v2: Vector2D;
  normal: Vector2D;
}

export interface CollisionStats {
  broadphasePairs: number;
  collisions: number;
}

export class CollisionSystem {
  private grid = new SpatialGrid(128);
  private contactMap = new Map<string, PersistentContact>();
  private stats: CollisionStats = { broadphasePairs: 0, collisions: 0 };
  private activePairs: Array<[Entity, Entity]> = [];
  private debugContacts: Vector2D[] = [];
  private debugNormals: Array<{ point: Vector2D; normal: Vector2D }> = [];

  constructor(private readonly physicsSystem: PhysicsSystem) {}

  reset(): void {
    this.grid.clear();
    this.contactMap.clear();
    this.activePairs = [];
    this.debugContacts = [];
    this.debugNormals = [];
    this.stats = { broadphasePairs: 0, collisions: 0 };
  }

  getActivePairs(): ReadonlyArray<[Entity, Entity]> {
    return this.activePairs;
  }

  getStats(): CollisionStats {
    return this.stats;
  }

  getDebugContacts(): Vector2D[] {
    return this.debugContacts;
  }

  getDebugNormals(): Array<{ point: Vector2D; normal: Vector2D }> {
    return this.debugNormals;
  }

  getLastManifolds(): ReadonlyMap<string, PersistentContact> {
    return this.contactMap;
  }

  update(world: World, dt: number): void {
    const entities = world.query("transform", "collider", "physics");
    const checkedPairs = new Set<string>();
    const activeKeys = new Set<string>();
    const manifolds: PersistentContact[] = [];
    const wokenQueue: Entity[] = [];

    this.stats = { broadphasePairs: 0, collisions: 0 };
    this.activePairs = [];
    this.debugContacts = [];
    this.debugNormals = [];

    this.grid.clear();
    for (const ent of entities) this.grid.insert(world, ent);

    for (const entityA of entities) {
      const neighbours = this.grid.getPotentialColliders(world, entityA);
      for (const entityB of neighbours) {
        this.tryResolvePair(entityA, entityB, world, checkedPairs, activeKeys, manifolds, wokenQueue);
      }
    }

    // Propagate wakes through touching sleeping stacks on the same step
    while (wokenQueue.length > 0) {
      const woken = wokenQueue.pop()!;
      const neighbours = this.grid.getPotentialColliders(world, woken);
      for (const neighbour of neighbours) {
        this.tryResolvePair(woken, neighbour, world, checkedPairs, activeKeys, manifolds, wokenQueue);
      }
    }

    for (const key of this.contactMap.keys()) {
      if (!activeKeys.has(key)) this.contactMap.delete(key);
    }

    this.stats.collisions = manifolds.length;
    this.activePairs = manifolds.map((m) => [m.entityA, m.entityB]);

    for (const manifold of manifolds) this.prepareContacts(manifold, world, dt);
    for (const manifold of manifolds) this.warmStart(manifold, world);

    for (let iter = 0; iter < EngineConfig.physics.solverIterations; iter++) {
      const reverse = (iter & 1) === 1;
      if (reverse) {
        for (let i = manifolds.length - 1; i >= 0; i--) {
          this.solveVelocity(manifolds[i], world, true);
        }
      } else {
        for (let i = 0; i < manifolds.length; i++) {
          this.solveVelocity(manifolds[i], world, false);
        }
      }
    }

    this.solvePositions(manifolds, world);

    if (EngineConfig.debug.enabled) {
      this.captureDebugData(manifolds);
    }
  }

  private tryResolvePair(
    rawA: Entity,
    rawB: Entity,
    world: World,
    checkedPairs: Set<string>,
    activeKeys: Set<string>,
    manifolds: PersistentContact[],
    wokenQueue: Entity[],
  ): void {
    if (rawA === rawB) return;

    const entityA = rawA < rawB ? rawA : rawB;
    const entityB = rawA < rawB ? rawB : rawA;
    const pairKey = `${entityA}-${entityB}`;
    if (checkedPairs.has(pairKey)) return;
    checkedPairs.add(pairKey);
    this.stats.broadphasePairs++;

    const cA = world.getComponent<Collider>(entityA, "collider")!;
    const cB = world.getComponent<Collider>(entityB, "collider")!;
    if (cA.isStatic && cB.isStatic) return;

    const pA = world.getComponent<Physics>(entityA, "physics")!;
    const pB = world.getComponent<Physics>(entityB, "physics")!;
    const aAsleep = !cA.isStatic && (pA.isSleeping || this.physicsSystem.isSleeping(entityA));
    const bAsleep = !cB.isStatic && (pB.isSleeping || this.physicsSystem.isSleeping(entityB));

    // Skip pairs where neither body can move or wake the other
    if ((aAsleep && bAsleep) || (aAsleep && cB.isStatic) || (bAsleep && cA.isStatic)) {
      return;
    }

    const tA = world.getComponent<Transform>(entityA, "transform")!;
    const tB = world.getComponent<Transform>(entityB, "transform")!;
    if (!this.checkAABB(tA, tB, cA, cB)) return;

    const manifold = this.buildManifold(entityA, entityB, world, pairKey);
    if (!manifold) return;

    if (aAsleep) {
      this.physicsSystem.wake(world, entityA);
      wokenQueue.push(entityA);
    }
    if (bAsleep) {
      this.physicsSystem.wake(world, entityB);
      wokenQueue.push(entityB);
    }

    activeKeys.add(pairKey);
    manifolds.push(manifold);
  }

  private buildManifold(a: Entity, b: Entity, world: World, pairKey: string): PersistentContact | null {
    const tA = world.getComponent<Transform>(a, "transform")!;
    const tB = world.getComponent<Transform>(b, "transform")!;
    const cA = world.getComponent<Collider>(a, "collider")!;
    const cB = world.getComponent<Collider>(b, "collider")!;

    let raw: RawManifold | null = null;
    if (cA.shape === "circle" && cB.shape === "circle") {
      raw = this.collideCircles(tA, cA, tB, cB);
    } else if (cA.shape === "circle") {
      raw = this.collidePolygonCircle(tB, cB, tA, cA);
      if (raw) raw.normal.scale(-1);
    } else if (cB.shape === "circle") {
      raw = this.collidePolygonCircle(tA, cA, tB, cB);
    } else {
      raw = this.collidePolygons(tA, cA, tB, cB);
    }

    if (!raw || raw.contacts.length === 0) return null;

    const existing = this.contactMap.get(pairKey);
    const sameSide = existing !== undefined && existing.normal.dot(raw.normal) > 0.7;
    const usedPrev = new Array<boolean>(existing?.contactStates.length ?? 0).fill(false);

    const contactStates: ContactState[] = raw.contacts.map((contact) => {
      if (sameSide && existing) {
        let bestIdx = -1;
        let bestDistSq = WARM_START_MATCH_DIST_SQ;
        for (let j = 0; j < existing.contactStates.length; j++) {
          if (usedPrev[j]) continue;
          const distSq = Vector2D.distSq(contact, existing.contactStates[j].position);
          if (distSq < bestDistSq) {
            bestDistSq = distSq;
            bestIdx = j;
          }
        }
        if (bestIdx !== -1) {
          usedPrev[bestIdx] = true;
          const prev = existing.contactStates[bestIdx];
          return {
            normalImpulse: prev.normalImpulse,
            tangentImpulse: prev.tangentImpulse,
            restitutionBias: 0,
            position: contact.clone(),
          };
        }
      }
      return {
        normalImpulse: 0,
        tangentImpulse: 0,
        restitutionBias: 0,
        position: contact.clone(),
      };
    });

    const manifold: PersistentContact = {
      entityA: a,
      entityB: b,
      normal: raw.normal,
      depth: raw.depth,
      contacts: raw.contacts,
      contactStates,
      initialRelPos: Vector2D.sub(tB.position, tA.position),
    };

    this.contactMap.set(pairKey, manifold);
    return manifold;
  }

  private collideCircles(tA: Transform, cA: Collider, tB: Transform, cB: Collider): RawManifold | null {
    const rA = cA.width / 2;
    const rB = cB.width / 2;
    const rSum = rA + rB;
    const dx = tB.position.x - tA.position.x;
    const dy = tB.position.y - tA.position.y;
    const distSq = dx * dx + dy * dy;

    if (distSq >= rSum * rSum) return null;

    const dist = Math.sqrt(distSq);
    const normal = dist > 1e-6 ? new Vector2D(dx / dist, dy / dist) : new Vector2D(0, -1);
    const depth = rSum - dist;
    const contactOffset = rA - depth * 0.5;
    const contact = new Vector2D(tA.position.x + normal.x * contactOffset, tA.position.y + normal.y * contactOffset);

    return { normal, depth, contacts: [contact] };
  }

  private collidePolygonCircle(polyT: Transform, polyC: Collider, circleT: Transform, circleC: Collider): RawManifold | null {
    const radius = circleC.width / 2;
    const verts = this.getPolygonVertices(polyT, polyC);
    const edges = this.getPolygonEdges(verts, polyT.position);
    if (edges.length === 0) return null;

    const center = circleT.position;
    let bestSep = -Infinity;
    let bestEdge = edges[0];

    for (const edge of edges) {
      const sep = (center.x - edge.v1.x) * edge.normal.x + (center.y - edge.v1.y) * edge.normal.y;
      if (sep > radius) return null;
      if (sep > bestSep) {
        bestSep = sep;
        bestEdge = edge;
      }
    }

    if (bestSep < 0) {
      const normal = bestEdge.normal.clone();
      const depth = radius - bestSep;
      const contact = new Vector2D(
        center.x - normal.x * (radius - depth * 0.5),
        center.y - normal.y * (radius - depth * 0.5),
      );
      return { normal, depth, contacts: [contact] };
    }

    const edgeVecX = bestEdge.v2.x - bestEdge.v1.x;
    const edgeVecY = bestEdge.v2.y - bestEdge.v1.y;
    const edgeLenSq = edgeVecX * edgeVecX + edgeVecY * edgeVecY;
    const proj = (center.x - bestEdge.v1.x) * edgeVecX + (center.y - bestEdge.v1.y) * edgeVecY;

    let closestX: number;
    let closestY: number;
    if (proj <= 0 || edgeLenSq < 1e-10) {
      closestX = bestEdge.v1.x;
      closestY = bestEdge.v1.y;
    } else if (proj >= edgeLenSq) {
      closestX = bestEdge.v2.x;
      closestY = bestEdge.v2.y;
    } else {
      const t = proj / edgeLenSq;
      closestX = bestEdge.v1.x + edgeVecX * t;
      closestY = bestEdge.v1.y + edgeVecY * t;
    }

    const diffX = center.x - closestX;
    const diffY = center.y - closestY;
    const distSq = diffX * diffX + diffY * diffY;
    if (distSq >= radius * radius) return null;

    const dist = Math.sqrt(distSq);
    const normal = dist > 1e-6 ? new Vector2D(diffX / dist, diffY / dist) : bestEdge.normal.clone();
    const depth = radius - dist;
    const contact = new Vector2D(closestX + normal.x * (depth * 0.5), closestY + normal.y * (depth * 0.5));

    return { normal, depth, contacts: [contact] };
  }

  private collidePolygons(tA: Transform, cA: Collider, tB: Transform, cB: Collider): RawManifold | null {
    const vertsA = this.getPolygonVertices(tA, cA);
    const vertsB = this.getPolygonVertices(tB, cB);
    const edgesA = this.getPolygonEdges(vertsA, tA.position);
    const edgesB = this.getPolygonEdges(vertsB, tB.position);

    if (edgesA.length === 0 || edgesB.length === 0) return null;

    let minOverlap = Infinity;
    let smallestAxis = new Vector2D();

    for (const edge of edgesA) {
      const p1 = this.project(vertsA, edge.normal);
      const p2 = this.project(vertsB, edge.normal);
      if (p1.max < p2.min || p2.max < p1.min) return null;

      const overlap = Math.min(p1.max, p2.max) - Math.max(p1.min, p2.min);
      if (overlap < minOverlap) {
        minOverlap = overlap;
        smallestAxis = edge.normal.clone();
      }
    }

    for (const edge of edgesB) {
      const p1 = this.project(vertsA, edge.normal);
      const p2 = this.project(vertsB, edge.normal);
      if (p1.max < p2.min || p2.max < p1.min) return null;

      const overlap = Math.min(p1.max, p2.max) - Math.max(p1.min, p2.min);
      if (overlap < minOverlap) {
        minOverlap = overlap;
        smallestAxis = edge.normal.clone();
      }
    }

    if (Vector2D.sub(tB.position, tA.position).dot(smallestAxis) < 0) {
      smallestAxis.scale(-1);
    }

    const contacts = this.buildPolygonContacts(edgesA, edgesB, smallestAxis);
    if (contacts.length === 0) return null;

    return { normal: smallestAxis, depth: minOverlap, contacts };
  }

  private buildPolygonContacts(edgesA: PolygonEdge[], edgesB: PolygonEdge[], normal: Vector2D): Vector2D[] {
    // Select best face on A along +normal and best face on B along -normal
    let bestA = edgesA[0];
    let bestDotA = -Infinity;
    for (const edge of edgesA) {
      const d = edge.normal.dot(normal);
      if (d > bestDotA) {
        bestDotA = d;
        bestA = edge;
      }
    }

    let bestB = edgesB[0];
    let bestDotB = -Infinity;
    for (const edge of edgesB) {
      const d = -edge.normal.dot(normal);
      if (d > bestDotB) {
        bestDotB = d;
        bestB = edge;
      }
    }

    // Reference face is the one most aligned with the collision normal
    const useAAsRef = bestDotA + 1e-4 >= bestDotB;
    const refEdge = useAAsRef ? bestA : bestB;
    const incEdges = useAAsRef ? edgesB : edgesA;
    const refOutwardNormal = refEdge.normal;

    // Incident edge is the face on the other body most anti-parallel to refOutwardNormal
    let incEdge = incEdges[0];
    let minIncDot = Infinity;
    for (const edge of incEdges) {
      const d = edge.normal.dot(refOutwardNormal);
      if (d < minIncDot) {
        minIncDot = d;
        incEdge = edge;
      }
    }

    // Clip incident segment against the two side planes of the reference face
    const refDir = Vector2D.sub(refEdge.v2, refEdge.v1).normalize();
    let clipped = this.clip(incEdge.v1, incEdge.v2, refDir, refDir.dot(refEdge.v1));
    if (clipped.length < 2) {
      return clipped.filter((p) => refOutwardNormal.dot(p) - refOutwardNormal.dot(refEdge.v1) <= FACE_CLIP_TOLERANCE);
    }

    clipped = this.clip(clipped[0], clipped[1], Vector2D.scale(refDir, -1), -refDir.dot(refEdge.v2));
    if (clipped.length === 0) return [];

    const refOffset = refOutwardNormal.dot(refEdge.v1);
    const contacts = clipped.filter((p) => refOutwardNormal.dot(p) - refOffset <= FACE_CLIP_TOLERANCE);

    if (contacts.length > 0) return contacts;

    // Fallback: deepest clipped point along -refOutwardNormal
    let deepest = clipped[0];
    let minSep = refOutwardNormal.dot(deepest) - refOffset;
    for (let i = 1; i < clipped.length; i++) {
      const sep = refOutwardNormal.dot(clipped[i]) - refOffset;
      if (sep < minSep) {
        minSep = sep;
        deepest = clipped[i];
      }
    }
    return [deepest];
  }

  private prepareContacts(m: PersistentContact, world: World, dt: number): void {
    const pA = world.getComponent<Physics>(m.entityA, "physics")!;
    const pB = world.getComponent<Physics>(m.entityB, "physics")!;
    const tA = world.getComponent<Transform>(m.entityA, "transform")!;
    const tB = world.getComponent<Transform>(m.entityB, "transform")!;
    const cA = world.getComponent<Collider>(m.entityA, "collider")!;
    const cB = world.getComponent<Collider>(m.entityB, "collider")!;

    const restitution = Math.min(cA.bounce, cB.bounce);
    const gravityMag = Math.hypot(EngineConfig.physics.gravityX, EngineConfig.physics.gravityY);
    const restitutionSlop = Math.max(25, gravityMag * dt * 2.2);

    for (let i = 0; i < m.contacts.length; i++) {
      const contact = m.contacts[i];
      const rAx = contact.x - tA.position.x;
      const rAy = contact.y - tA.position.y;
      const rBx = contact.x - tB.position.x;
      const rBy = contact.y - tB.position.y;

      const velAX = pA.velocity.x - pA.angularVelocity * rAy;
      const velAY = pA.velocity.y + pA.angularVelocity * rAx;
      const velBX = pB.velocity.x - pB.angularVelocity * rBy;
      const velBY = pB.velocity.y + pB.angularVelocity * rBx;

      const relNormalVel = (velBX - velAX) * m.normal.x + (velBY - velAY) * m.normal.y;
      m.contactStates[i].restitutionBias = relNormalVel < -restitutionSlop ? -restitution * relNormalVel : 0;
    }
  }

  private warmStart(m: PersistentContact, world: World): void {
    const pA = world.getComponent<Physics>(m.entityA, "physics")!;
    const pB = world.getComponent<Physics>(m.entityB, "physics")!;
    const tA = world.getComponent<Transform>(m.entityA, "transform")!;
    const tB = world.getComponent<Transform>(m.entityB, "transform")!;
    const cA = world.getComponent<Collider>(m.entityA, "collider")!;
    const cB = world.getComponent<Collider>(m.entityB, "collider")!;

    const invMassA = cA.isStatic ? 0 : pA.invMass;
    const invMassB = cB.isStatic ? 0 : pB.invMass;
    const invInertiaA = cA.isStatic ? 0 : pA.invInertia;
    const invInertiaB = cB.isStatic ? 0 : pB.invInertia;
    const tangentX = -m.normal.y;
    const tangentY = m.normal.x;

    for (let i = 0; i < m.contacts.length; i++) {
      const cs = m.contactStates[i];
      if (cs.normalImpulse === 0 && cs.tangentImpulse === 0) continue;

      const contact = m.contacts[i];
      const rAx = contact.x - tA.position.x;
      const rAy = contact.y - tA.position.y;
      const rBx = contact.x - tB.position.x;
      const rBy = contact.y - tB.position.y;

      const impulseX = m.normal.x * cs.normalImpulse + tangentX * cs.tangentImpulse;
      const impulseY = m.normal.y * cs.normalImpulse + tangentY * cs.tangentImpulse;

      if (!cA.isStatic && invMassA > 0) {
        pA.velocity.x -= impulseX * invMassA;
        pA.velocity.y -= impulseY * invMassA;
        pA.angularVelocity -= (rAx * impulseY - rAy * impulseX) * invInertiaA;
      }
      if (!cB.isStatic && invMassB > 0) {
        pB.velocity.x += impulseX * invMassB;
        pB.velocity.y += impulseY * invMassB;
        pB.angularVelocity += (rBx * impulseY - rBy * impulseX) * invInertiaB;
      }
    }
  }

  private solveVelocity(m: PersistentContact, world: World, reverseContacts = false): void {
    const pA = world.getComponent<Physics>(m.entityA, "physics")!;
    const pB = world.getComponent<Physics>(m.entityB, "physics")!;
    const tA = world.getComponent<Transform>(m.entityA, "transform")!;
    const tB = world.getComponent<Transform>(m.entityB, "transform")!;
    const cA = world.getComponent<Collider>(m.entityA, "collider")!;
    const cB = world.getComponent<Collider>(m.entityB, "collider")!;

    const invMassA = cA.isStatic ? 0 : pA.invMass;
    const invMassB = cB.isStatic ? 0 : pB.invMass;
    if (invMassA + invMassB === 0) return;

    const invInertiaA = cA.isStatic ? 0 : pA.invInertia;
    const invInertiaB = cB.isStatic ? 0 : pB.invInertia;
    const tangentX = -m.normal.y;
    const tangentY = m.normal.x;
    const friction = Math.sqrt(cA.friction * cB.friction);

    const count = m.contacts.length;

    // Use 2x2 block solver for dual-contact normal constraints to prevent flat-edge wobble
    if (count === 2) {
      this.solveDualNormalBlock(m, pA, pB, tA, tB, cA, cB, invMassA, invMassB, invInertiaA, invInertiaB);
    } else {
      for (let i = 0; i < count; i++) {
        this.solveSingleNormal(m, i, pA, pB, tA, tB, cA, cB, invMassA, invMassB, invInertiaA, invInertiaB);
      }
    }

    for (let step = 0; step < count; step++) {
      const i = reverseContacts ? count - 1 - step : step;
      const cs = m.contactStates[i];
      const contact = m.contacts[i];
      const rAx = contact.x - tA.position.x;
      const rAy = contact.y - tA.position.y;
      const rBx = contact.x - tB.position.x;
      const rBy = contact.y - tB.position.y;

      const velAX = pA.velocity.x - pA.angularVelocity * rAy;
      const velAY = pA.velocity.y + pA.angularVelocity * rAx;
      const velBX = pB.velocity.x - pB.angularVelocity * rBy;
      const velBY = pB.velocity.y + pB.angularVelocity * rBx;
      const relVelX = velBX - velAX;
      const relVelY = velBY - velAY;

      const velAlongTangent = relVelX * tangentX + relVelY * tangentY;
      const rACrossT = rAx * tangentY - rAy * tangentX;
      const rBCrossT = rBx * tangentY - rBy * tangentX;
      const denomT = invMassA + invMassB + rACrossT * rACrossT * invInertiaA + rBCrossT * rBCrossT * invInertiaB;

      if (denomT !== 0) {
        const rawTangentImpulse = -velAlongTangent / denomT;
        const maxFriction = cs.normalImpulse * friction;
        const prevTangentImpulse = cs.tangentImpulse;
        cs.tangentImpulse = Math.max(-maxFriction, Math.min(maxFriction, prevTangentImpulse + rawTangentImpulse));
        const tangentImpulse = cs.tangentImpulse - prevTangentImpulse;

        const tImpX = tangentX * tangentImpulse;
        const tImpY = tangentY * tangentImpulse;

        if (!cA.isStatic && invMassA > 0) {
          pA.velocity.x -= tImpX * invMassA;
          pA.velocity.y -= tImpY * invMassA;
          pA.angularVelocity -= (rAx * tImpY - rAy * tImpX) * invInertiaA;
        }
        if (!cB.isStatic && invMassB > 0) {
          pB.velocity.x += tImpX * invMassB;
          pB.velocity.y += tImpY * invMassB;
          pB.angularVelocity += (rBx * tImpY - rBy * tImpX) * invInertiaB;
        }
      }
    }
  }

  private solveSingleNormal(
    m: PersistentContact,
    index: number,
    pA: Physics,
    pB: Physics,
    tA: Transform,
    tB: Transform,
    cA: Collider,
    cB: Collider,
    invMassA: number,
    invMassB: number,
    invInertiaA: number,
    invInertiaB: number,
  ): void {
    const cs = m.contactStates[index];
    const contact = m.contacts[index];
    const rAx = contact.x - tA.position.x;
    const rAy = contact.y - tA.position.y;
    const rBx = contact.x - tB.position.x;
    const rBy = contact.y - tB.position.y;

    const velAX = pA.velocity.x - pA.angularVelocity * rAy;
    const velAY = pA.velocity.y + pA.angularVelocity * rAx;
    const velBX = pB.velocity.x - pB.angularVelocity * rBy;
    const velBY = pB.velocity.y + pB.angularVelocity * rBx;
    const velAlongNormal = (velBX - velAX) * m.normal.x + (velBY - velAY) * m.normal.y;

    const rACrossN = rAx * m.normal.y - rAy * m.normal.x;
    const rBCrossN = rBx * m.normal.y - rBy * m.normal.x;
    const denomN = invMassA + invMassB + rACrossN * rACrossN * invInertiaA + rBCrossN * rBCrossN * invInertiaB;
    if (denomN === 0) return;

    let normalImpulse = (cs.restitutionBias - velAlongNormal) / denomN;
    const prevNormalImpulse = cs.normalImpulse;
    cs.normalImpulse = Math.max(prevNormalImpulse + normalImpulse, 0);
    normalImpulse = cs.normalImpulse - prevNormalImpulse;

    const nImpX = m.normal.x * normalImpulse;
    const nImpY = m.normal.y * normalImpulse;

    if (!cA.isStatic && invMassA > 0) {
      pA.velocity.x -= nImpX * invMassA;
      pA.velocity.y -= nImpY * invMassA;
      pA.angularVelocity -= (rAx * nImpY - rAy * nImpX) * invInertiaA;
    }
    if (!cB.isStatic && invMassB > 0) {
      pB.velocity.x += nImpX * invMassB;
      pB.velocity.y += nImpY * invMassB;
      pB.angularVelocity += (rBx * nImpY - rBy * nImpX) * invInertiaB;
    }
  }

  private solveDualNormalBlock(
    m: PersistentContact,
    pA: Physics,
    pB: Physics,
    tA: Transform,
    tB: Transform,
    cA: Collider,
    cB: Collider,
    invMassA: number,
    invMassB: number,
    invInertiaA: number,
    invInertiaB: number,
  ): void {
    const cs0 = m.contactStates[0];
    const cs1 = m.contactStates[1];
    const c0 = m.contacts[0];
    const c1 = m.contacts[1];

    const rA0x = c0.x - tA.position.x;
    const rA0y = c0.y - tA.position.y;
    const rB0x = c0.x - tB.position.x;
    const rB0y = c0.y - tB.position.y;

    const rA1x = c1.x - tA.position.x;
    const rA1y = c1.y - tA.position.y;
    const rB1x = c1.x - tB.position.x;
    const rB1y = c1.y - tB.position.y;

    const rnA0 = rA0x * m.normal.y - rA0y * m.normal.x;
    const rnB0 = rB0x * m.normal.y - rB0y * m.normal.x;
    const rnA1 = rA1x * m.normal.y - rA1y * m.normal.x;
    const rnB1 = rB1x * m.normal.y - rB1y * m.normal.x;

    const k11 = invMassA + invMassB + rnA0 * rnA0 * invInertiaA + rnB0 * rnB0 * invInertiaB;
    const k22 = invMassA + invMassB + rnA1 * rnA1 * invInertiaA + rnB1 * rnB1 * invInertiaB;
    const k12 = invMassA + invMassB + rnA0 * rnA1 * invInertiaA + rnB0 * rnB1 * invInertiaB;
    const det = k11 * k22 - k12 * k12;

    // Fall back to sequential if contacts are nearly coincident
    if (k11 * k11 >= 1000 * det || det <= 1e-12) {
      this.solveSingleNormal(m, 0, pA, pB, tA, tB, cA, cB, invMassA, invMassB, invInertiaA, invInertiaB);
      this.solveSingleNormal(m, 1, pA, pB, tA, tB, cA, cB, invMassA, invMassB, invInertiaA, invInertiaB);
      return;
    }

    const vn0 =
      (pB.velocity.x - pB.angularVelocity * rB0y - (pA.velocity.x - pA.angularVelocity * rA0y)) * m.normal.x +
      (pB.velocity.y + pB.angularVelocity * rB0x - (pA.velocity.y + pA.angularVelocity * rA0x)) * m.normal.y;
    const vn1 =
      (pB.velocity.x - pB.angularVelocity * rB1y - (pA.velocity.x - pA.angularVelocity * rA1y)) * m.normal.x +
      (pB.velocity.y + pB.angularVelocity * rB1x - (pA.velocity.y + pA.angularVelocity * rA1x)) * m.normal.y;

    const a0 = cs0.normalImpulse;
    const a1 = cs1.normalImpulse;
    const b0 = cs0.restitutionBias - vn0 + k11 * a0 + k12 * a1;
    const b1 = cs1.restitutionBias - vn1 + k12 * a0 + k22 * a1;

    const invDet = 1 / det;
    let x0 = (k22 * b0 - k12 * b1) * invDet;
    let x1 = (k11 * b1 - k12 * b0) * invDet;

    if (x0 < 0 || x1 < 0) {
      const cand0X1 = b1 / k22;
      if (cand0X1 >= 0 && k12 * cand0X1 - b0 >= 0) {
        x0 = 0;
        x1 = cand0X1;
      } else {
        const cand1X0 = b0 / k11;
        if (cand1X0 >= 0 && k12 * cand1X0 - b1 >= 0) {
          x0 = cand1X0;
          x1 = 0;
        } else if (b0 <= 0 && b1 <= 0) {
          x0 = 0;
          x1 = 0;
        } else {
          this.solveSingleNormal(m, 0, pA, pB, tA, tB, cA, cB, invMassA, invMassB, invInertiaA, invInertiaB);
          this.solveSingleNormal(m, 1, pA, pB, tA, tB, cA, cB, invMassA, invMassB, invInertiaA, invInertiaB);
          return;
        }
      }
    }

    const d0 = x0 - a0;
    const d1 = x1 - a1;
    cs0.normalImpulse = x0;
    cs1.normalImpulse = x1;

    const imp0X = m.normal.x * d0;
    const imp0Y = m.normal.y * d0;
    const imp1X = m.normal.x * d1;
    const imp1Y = m.normal.y * d1;
    const totalImpX = imp0X + imp1X;
    const totalImpY = imp0Y + imp1Y;

    if (!cA.isStatic && invMassA > 0) {
      pA.velocity.x -= totalImpX * invMassA;
      pA.velocity.y -= totalImpY * invMassA;
      pA.angularVelocity -= (rA0x * imp0Y - rA0y * imp0X + (rA1x * imp1Y - rA1y * imp1X)) * invInertiaA;
    }
    if (!cB.isStatic && invMassB > 0) {
      pB.velocity.x += totalImpX * invMassB;
      pB.velocity.y += totalImpY * invMassB;
      pB.angularVelocity += (rB0x * imp0Y - rB0y * imp0X + (rB1x * imp1Y - rB1y * imp1X)) * invInertiaB;
    }
  }

  private solvePositions(manifolds: PersistentContact[], world: World): void {
    for (let iter = 0; iter < POSITION_ITERATIONS; iter++) {
      const reverse = (iter & 1) === 1;
      for (let step = 0; step < manifolds.length; step++) {
        const m = manifolds[reverse ? manifolds.length - 1 - step : step];
        const pA = world.getComponent<Physics>(m.entityA, "physics")!;
        const pB = world.getComponent<Physics>(m.entityB, "physics")!;
        const tA = world.getComponent<Transform>(m.entityA, "transform")!;
        const tB = world.getComponent<Transform>(m.entityB, "transform")!;
        const cA = world.getComponent<Collider>(m.entityA, "collider")!;
        const cB = world.getComponent<Collider>(m.entityB, "collider")!;

        const invMassA = cA.isStatic ? 0 : pA.invMass;
        const invMassB = cB.isStatic ? 0 : pB.invMass;
        const totalInvMass = invMassA + invMassB;
        if (totalInvMass === 0) continue;

        const relDeltaX = tB.position.x - tA.position.x - m.initialRelPos.x;
        const relDeltaY = tB.position.y - tA.position.y - m.initialRelPos.y;
        const effectiveDepth = m.depth - (relDeltaX * m.normal.x + relDeltaY * m.normal.y);

        const penetration = Math.max(effectiveDepth - PENETRATION_SLOP, 0);
        if (penetration <= 0) continue;

        const correctionDist = Math.min(penetration * BAUMGARTE_FACTOR, MAX_POSITION_CORRECTION);
        const correctionPerInvMass = correctionDist / totalInvMass;
        const corrX = m.normal.x * correctionPerInvMass;
        const corrY = m.normal.y * correctionPerInvMass;

        if (!cA.isStatic && invMassA > 0) {
          tA.position.x -= corrX * invMassA;
          tA.position.y -= corrY * invMassA;
        }
        if (!cB.isStatic && invMassB > 0) {
          tB.position.x += corrX * invMassB;
          tB.position.y += corrY * invMassB;
        }
      }
    }
  }

  private getPolygonVertices(transform: Transform, collider: Collider): Vector2D[] {
    const localVerts = collider.vertices.length > 0 ? collider.vertices : this.getBoxVertices(collider);
    const cos = Math.cos(transform.angle);
    const sin = Math.sin(transform.angle);

    return localVerts.map(
      (v) => new Vector2D(transform.position.x + v.x * cos - v.y * sin, transform.position.y + v.x * sin + v.y * cos),
    );
  }

  private getBoxVertices(collider: Collider): Vector2D[] {
    const hw = collider.width / 2;
    const hh = collider.height / 2;
    return [new Vector2D(-hw, -hh), new Vector2D(hw, -hh), new Vector2D(hw, hh), new Vector2D(-hw, hh)];
  }

  private getPolygonEdges(verts: Vector2D[], center: Vector2D): PolygonEdge[] {
    const edges: PolygonEdge[] = [];
    for (let i = 0; i < verts.length; i++) {
      const v1 = verts[i];
      const v2 = verts[(i + 1) % verts.length];
      const dx = v2.x - v1.x;
      const dy = v2.y - v1.y;
      const lenSq = dx * dx + dy * dy;
      if (lenSq < 1e-10) continue;

      const invLen = 1 / Math.sqrt(lenSq);
      let nx = -dy * invLen;
      let ny = dx * invLen;

      // Ensure outward normal regardless of vertex winding
      const toEdgeX = (v1.x + v2.x) * 0.5 - center.x;
      const toEdgeY = (v1.y + v2.y) * 0.5 - center.y;
      if (toEdgeX * nx + toEdgeY * ny < 0) {
        nx = -nx;
        ny = -ny;
      }

      edges.push({ v1, v2, normal: new Vector2D(nx, ny) });
    }
    return edges;
  }

  private project(verts: Vector2D[], axis: Vector2D): { min: number; max: number } {
    let min = axis.dot(verts[0]);
    let max = min;
    for (let i = 1; i < verts.length; i++) {
      const p = axis.dot(verts[i]);
      if (p < min) min = p;
      else if (p > max) max = p;
    }
    return { min, max };
  }

  private checkAABB(tA: Transform, tB: Transform, cA: Collider, cB: Collider): boolean {
    const a = this.computeAABB(tA, cA);
    const b = this.computeAABB(tB, cB);
    return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
  }

  private computeAABB(transform: Transform, collider: Collider): { minX: number; minY: number; maxX: number; maxY: number } {
    if (collider.shape === "circle") {
      const radius = collider.width / 2;
      return {
        minX: transform.position.x - radius,
        minY: transform.position.y - radius,
        maxX: transform.position.x + radius,
        maxY: transform.position.y + radius,
      };
    }

    const verts = this.getPolygonVertices(transform, collider);
    let minX = verts[0].x;
    let minY = verts[0].y;
    let maxX = verts[0].x;
    let maxY = verts[0].y;

    for (let i = 1; i < verts.length; i++) {
      const v = verts[i];
      if (v.x < minX) minX = v.x;
      if (v.y < minY) minY = v.y;
      if (v.x > maxX) maxX = v.x;
      if (v.y > maxY) maxY = v.y;
    }

    return { minX, minY, maxX, maxY };
  }

  private clip(v1: Vector2D, v2: Vector2D, normal: Vector2D, offset: number): Vector2D[] {
    const d1 = normal.dot(v1) - offset;
    const d2 = normal.dot(v2) - offset;
    const points: Vector2D[] = [];

    if (d1 >= 0) points.push(v1.clone());
    if (d2 >= 0) points.push(v2.clone());
    if (d1 * d2 < 0) {
      const t = d1 / (d1 - d2);
      points.push(new Vector2D(v1.x + (v2.x - v1.x) * t, v1.y + (v2.y - v1.y) * t));
    }

    return points;
  }

  private captureDebugData(manifolds: PersistentContact[]): void {
    for (const manifold of manifolds) {
      for (const contact of manifold.contacts) {
        this.debugContacts.push(contact.clone());
        this.debugNormals.push({ point: contact.clone(), normal: manifold.normal.clone() });
      }
    }
  }
}
