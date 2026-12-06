import assert from "node:assert/strict";
import { test } from "node:test";
import { Vector3 } from "three/webgpu";
import {
  AIRCRAFT_BOOST_SPEED,
  AIRCRAFT_CRUISE_SPEED,
  computeGroundAttitude,
  evaluateLandingSpot,
  resolveAircraftCollision,
  shortestAngleDelta,
  stepFlightVelocity,
} from "../src/aircraft-controller.ts";

test("computeGroundAttitude seats Transporter evenly on flat and sloped terrain", () => {
  const flat = computeGroundAttitude(445, 1521, 0, () => 181.3);
  assert.equal(flat.valid, true);
  assert.ok(Math.abs(flat.height - 181.3) < 0.05);
  assert.ok(Math.abs(flat.pitch) < 1e-6);
  assert.ok(Math.abs(flat.roll) < 1e-6);
  assert.ok(flat.slopeDeg < 0.1);

  // Sloped uphill toward north (-Z): nose is higher than rear when yaw = 0
  const sloped = computeGroundAttitude(0, 0, 0, (_x, z) => 200 - z * 0.15);
  assert.equal(sloped.valid, true);
  assert.ok(sloped.pitch > 0.1, `nose-up pitch expected, got ${sloped.pitch}`);
  assert.ok(Math.abs(sloped.roll) < 1e-6);
  assert.ok(sloped.slopeDeg > 8 && sloped.slopeDeg < 9.5);

  const missing = computeGroundAttitude(0, 0, 0, () => undefined);
  assert.equal(missing.valid, false);
});

test("evaluateLandingSpot rejects over-water and steep slopes while allowing dry gentle terrain", () => {
  const dry = evaluateLandingSpot(445, 1521, -1.2, () => 181.4, () => undefined);
  assert.equal(dry.ok, true);

  const overLake = evaluateLandingSpot(700, 1700, 0, () => 176.0, () => 180.0);
  assert.equal(overLake.ok, false);
  assert.equal(overLake.reason, "over_water");

  const steepCliff = evaluateLandingSpot(680, 1204, 0, (x) => 220 + x * 0.65, () => undefined);
  assert.equal(steepCliff.ok, false);
  assert.equal(steepCliff.reason, "too_steep");
});

test("resolveAircraftCollision keeps player outside the grounded Transporter ellipse", () => {
  const player = { x: 446.0, z: 1521.5 };
  const aircraft = { x: 445.0, z: 1521.0, yaw: -1.2 };
  const pushed = resolveAircraftCollision(player, aircraft, aircraft.yaw);
  assert.equal(pushed, true);
  const dist = Math.hypot(player.x - aircraft.x, player.z - aircraft.z);
  assert.ok(dist >= 3.9, `expected player pushed outside hull, dist=${dist}`);

  const far = { x: 432.0, z: 1518.0 };
  assert.equal(resolveAircraftCollision(far, aircraft, aircraft.yaw), false);
});

test("stepFlightVelocity builds smooth 3D cruise/boost momentum and aerodynamic glide", () => {
  const velocity = new Vector3();
  const dt = 1 / 60;
  let lastSpeed = 0;

  for (let i = 0; i < 120; i++) {
    const res = stepFlightVelocity({
      velocity,
      yaw: 0,
      pitch: 0.1,
      forwardInput: 1,
      strafeInput: 0,
      verticalInput: 0,
      boost: false,
      dt,
    });
    assert.ok(res.forwardSpeed >= lastSpeed - 1e-6, "acceleration is monotonic");
    lastSpeed = res.forwardSpeed;
  }
  assert.ok(lastSpeed > AIRCRAFT_CRUISE_SPEED * 0.9, `approaches cruise speed, got ${lastSpeed}`);
  assert.ok(velocity.y > 0, "positive pitch produces smooth aerodynamic climb");

  // Boost raises speed smoothly toward AIRCRAFT_BOOST_SPEED
  for (let i = 0; i < 120; i++) {
    stepFlightVelocity({
      velocity,
      yaw: 0,
      pitch: 0,
      forwardInput: 1,
      strafeInput: 0,
      verticalInput: 0,
      boost: true,
      dt,
    });
  }
  const boostSpeed = Math.hypot(velocity.x, velocity.z);
  assert.ok(boostSpeed > AIRCRAFT_CRUISE_SPEED * 1.5 && boostSpeed <= AIRCRAFT_BOOST_SPEED + 0.1);

  // Coasting decays gently without abrupt halt
  const beforeCoast = boostSpeed;
  stepFlightVelocity({
    velocity,
    yaw: 0,
    pitch: 0,
    forwardInput: 0,
    strafeInput: 0,
    verticalInput: 0,
    boost: false,
    dt,
  });
  const afterOneFrameCoast = Math.hypot(velocity.x, velocity.z);
  assert.ok(afterOneFrameCoast > beforeCoast * 0.98, "aerodynamic coasting stays silky smooth");
});

test("shortestAngleDelta wraps cleanly across ±π", () => {
  const delta = shortestAngleDelta(Math.PI - 0.1, -Math.PI + 0.1);
  assert.ok(Math.abs(delta - 0.2) < 1e-9);
});
