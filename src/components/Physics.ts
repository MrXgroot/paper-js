import { Component, ComponentType } from "../ecs/Component";
import { Vector2D } from "../core/Vector2D";

export class Physics implements Component {
  type: ComponentType = "physics";

  constructor(
    public velocity: Vector2D = new Vector2D(0, 0),
    public acceleration: Vector2D = new Vector2D(0, 0),
    public mass: number = 1,
    public invMass: number = mass === 0 ? 0 : 1 / mass,
    public gravityScale: number = 1,
    public torque: number = 0,
    public inertia: number = mass === 0 ? 0 : 1,
    public angularVelocity: number = 0,
    public isSleeping: boolean = false,
    public sleepTimer: number = 0,
    public invInertia: number = inertia <= 0 || invMass === 0 ? 0 : 1 / inertia,
  ) {
    if (invMass === 0) {
      this.mass = 0;
      this.inertia = 0;
      this.invInertia = 0;
    }
  }

  public setInertia(inertia: number): void {
    if (this.invMass === 0 || inertia <= 0 || !Number.isFinite(inertia)) {
      this.inertia = 0;
      this.invInertia = 0;
      return;
    }
    this.inertia = inertia;
    this.invInertia = 1 / inertia;
  }

  public wakeUp(): void {
    this.isSleeping = false;
    this.sleepTimer = 0;
  }
}
