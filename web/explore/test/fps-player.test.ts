import assert from "node:assert/strict";
import { test } from "node:test";
import { Vector3 } from "three/webgpu";
import {
  JUMP_SPEED,
  SPRINT_SPEED,
  stepFootMovement,
  WADE_SPEED_FACTOR,
  WALK_SPEED,
} from "../src/fps-player.ts";

const WORLD_BOUNDS = { minX: -4096, minZ: -4096, maxX: 4096, maxZ: 4096 };

test("stepFootMovement walks, sprints, jumps, and follows 3D terrain across the 8 km map", () => {
  const position = new Vector3(-2200, 210, 3100);
  const velocity = new Vector3();
  const groundAt = (x: number) => 210 + (x + 2200) * 0.1;

  let verticalVelocity = 0;
  let grounded = true;
  const dt = 1 / 60;

  // Walk east (+X = yaw -PI/2)
  for (let i = 0; i < 60; i++) {
    const res = stepFootMovement({
      position,
      velocity,
      verticalVelocity,
      grounded,
      yaw: -Math.PI / 2,
      forward: 1,
      right: 0,
      sprint: false,
      jump: false,
      dt,
      bounds: WORLD_BOUNDS,
      groundAt,
      waterLevelAt: () => undefined,
    });
    verticalVelocity = res.verticalVelocity;
    grounded = res.grounded;
  }
  assert.ok(position.x > -2196, "player walks cleanly far outside the Spiegelsee slice");
  assert.ok(Math.abs(position.y - groundAt(position.x)) < 1e-4, "player stays grounded on sloped terrain");
  assert.ok(Math.hypot(velocity.x, velocity.z) <= WALK_SPEED + 0.05);

  // Sprint + Jump
  const jumpRes = stepFootMovement({
    position,
    velocity,
    verticalVelocity,
    grounded,
    yaw: -Math.PI / 2,
    forward: 1,
    right: 0,
    sprint: true,
    jump: true,
    dt,
    bounds: WORLD_BOUNDS,
    groundAt,
    waterLevelAt: () => undefined,
  });
  assert.equal(jumpRes.grounded, false);
  assert.ok(jumpRes.verticalVelocity > JUMP_SPEED * 0.9);

  // Land after jump
  verticalVelocity = jumpRes.verticalVelocity;
  grounded = jumpRes.grounded;
  for (let i = 0; i < 90 && !grounded; i++) {
    const res = stepFootMovement({
      position,
      velocity,
      verticalVelocity,
      grounded,
      yaw: -Math.PI / 2,
      forward: 1,
      right: 0,
      sprint: true,
      jump: false,
      dt,
      bounds: WORLD_BOUNDS,
      groundAt,
      waterLevelAt: () => undefined,
    });
    verticalVelocity = res.verticalVelocity;
    grounded = res.grounded;
  }
  assert.equal(grounded, true);
  assert.ok(Math.hypot(velocity.x, velocity.z) <= SPRINT_SPEED + 0.05);
});

test("stepFootMovement wades safely over deep lake beds and respects world boundaries", () => {
  const position = new Vector3(700, 179.45, 1700);
  const velocity = new Vector3();

  const res = stepFootMovement({
    position,
    velocity,
    verticalVelocity: 0,
    grounded: true,
    yaw: 0,
    forward: 1,
    right: 0,
    sprint: false,
    jump: false,
    dt: 0.05,
    bounds: WORLD_BOUNDS,
    groundAt: () => 162, // deep lake bed
    waterLevelAt: () => 180,
  });
  assert.equal(res.inWater, true);
  assert.ok(position.y >= 179.4, `player floats/wades near surface instead of sinking, y=${position.y}`);
  assert.ok(Math.hypot(velocity.x, velocity.z) <= WALK_SPEED * WADE_SPEED_FACTOR + 0.05);

  // Clamp near 8 km edge
  const edgePos = new Vector3(4095, 200, 0);
  const edgeVel = new Vector3(50, 0, 0);
  stepFootMovement({
    position: edgePos,
    velocity: edgeVel,
    verticalVelocity: 0,
    grounded: true,
    yaw: -Math.PI / 2,
    forward: 1,
    right: 0,
    sprint: true,
    jump: false,
    dt: 0.1,
    bounds: WORLD_BOUNDS,
    groundAt: () => 200,
    waterLevelAt: () => undefined,
  });
  assert.ok(edgePos.x <= WORLD_BOUNDS.maxX - 4);
});
