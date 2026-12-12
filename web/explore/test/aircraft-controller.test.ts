import assert from "node:assert/strict";
import { test } from "node:test";
import { AnimationClip, Group, Vector3 } from "three/webgpu";
import {
  AIRCRAFT_BOOST_SPEED,
  AircraftAglCache,
  aircraftControlInputs,
  AIRCRAFT_CRUISE_SPEED,
  AIRCRAFT_LANDING_DURATION,
  AIRCRAFT_TAKEOFF_DURATION,
  computeGroundAttitude,
  evaluateLandingSpot,
  landingSpotCacheValid,
  resolveAircraftCollision,
  shortestAngleDelta,
  stepFlightVelocity,
  TransporterAircraft,
  type AircraftControlInput,
  type TransporterOptions,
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



test("AGL cache samples once per position and preserves ground/water arithmetic", () => {
  let groundCalls = 0, waterCalls = 0;
  const cache = new AircraftAglCache();
  const groundAt = (x: number, z: number) => {
    groundCalls++;
    return x + z;
  };
  const waterAt = () => {
    waterCalls++;
    return 12;
  };
  assert.equal(cache.read(10, 20, 2, groundAt, waterAt), 8);
  assert.equal(cache.read(10, 20, 2, groundAt, waterAt), 8);
  assert.equal(groundCalls, 1);
  assert.equal(waterCalls, 1);
  assert.equal(cache.read(10, 21, 2, groundAt, waterAt), 9, "vertical motion refreshes the cached value");
  assert.equal(groundCalls, 2);
  cache.refresh(10, 21, 2, groundAt, () => 30);
  assert.equal(cache.read(10, 21, 2, groundAt, waterAt), -9, "explicit frame refresh republishes water height for the same position");
  assert.equal(new AircraftAglCache().read(0, 10, 0, () => undefined, () => 0), null);
});

test("landing spot cache uses the configured time, movement and yaw tolerances", () => {
  assert.equal(landingSpotCacheValid(0.099, 0.6, 0.8, 0.019), true);
  assert.equal(landingSpotCacheValid(0.1, 0, 0, 0), false, "100 ms expires the cached evaluation");
  assert.equal(landingSpotCacheValid(0.05, 0.6, 0.81, 0), false, "more than 1 m horizontal movement invalidates it");
  assert.equal(landingSpotCacheValid(0.05, 0.6, 0.8, 0), true, "exactly 1 m remains inside the movement envelope");
  assert.equal(landingSpotCacheValid(0.05, 0, 0, 0.02), false, "0.02 rad of yaw motion invalidates it");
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

test("aircraftControlInputs maps every control key and its arrow alternative exactly", () => {
  const neutral: AircraftControlInput = { forwardInput: 0, turnOrStrafeInput: 0, verticalInput: 0, boostInput: false };
  assert.deepEqual(aircraftControlInputs(new Set()), neutral);

  const expect = (codes: string[], want: AircraftControlInput, label: string) =>
    assert.deepEqual(aircraftControlInputs(new Set(codes)), want, label);

  expect(["KeyW"], { forwardInput: 1, turnOrStrafeInput: 0, verticalInput: 0, boostInput: false }, "W = forward");
  expect(["ArrowUp"], { forwardInput: 1, turnOrStrafeInput: 0, verticalInput: 0, boostInput: false }, "ArrowUp = forward");
  expect(["KeyS"], { forwardInput: -1, turnOrStrafeInput: 0, verticalInput: 0, boostInput: false }, "S = reverse");
  expect(["ArrowDown"], { forwardInput: -1, turnOrStrafeInput: 0, verticalInput: 0, boostInput: false }, "ArrowDown = reverse");
  expect(["KeyA"], { forwardInput: 0, turnOrStrafeInput: 1, verticalInput: 0, boostInput: false }, "A = +1 (left)");
  expect(["ArrowLeft"], { forwardInput: 0, turnOrStrafeInput: 1, verticalInput: 0, boostInput: false }, "ArrowLeft = left");
  expect(["KeyD"], { forwardInput: 0, turnOrStrafeInput: -1, verticalInput: 0, boostInput: false }, "D = -1 (right)");
  expect(["ArrowRight"], { forwardInput: 0, turnOrStrafeInput: -1, verticalInput: 0, boostInput: false }, "ArrowRight = right");
  expect(["Space"], { forwardInput: 0, turnOrStrafeInput: 0, verticalInput: 1, boostInput: false }, "Space = up");
  for (const down of ["KeyC", "KeyQ", "ControlLeft", "ControlRight"]) {
    expect([down], { forwardInput: 0, turnOrStrafeInput: 0, verticalInput: -1, boostInput: false }, `${down} = down`);
  }
  expect(["ShiftLeft"], { forwardInput: 0, turnOrStrafeInput: 0, verticalInput: 0, boostInput: true }, "ShiftLeft = boost");
  expect(["ShiftRight"], { forwardInput: 0, turnOrStrafeInput: 0, verticalInput: 0, boostInput: true }, "ShiftRight = boost");
  expect(
    ["KeyW", "KeyA", "Space", "ShiftLeft"],
    { forwardInput: 1, turnOrStrafeInput: 1, verticalInput: 1, boostInput: true },
    "combined W+A+Space+Shift",
  );
});

test("aircraftControlInputs can reuse a caller-owned target object", () => {
  const target: AircraftControlInput = { forwardInput: 0, turnOrStrafeInput: 0, verticalInput: 0, boostInput: false };
  const first = aircraftControlInputs(new Set(["KeyW", "ShiftLeft"]), target);
  assert.equal(first, target);
  assert.equal(target.forwardInput, 1);
  assert.equal(target.boostInput, true);
  const second = aircraftControlInputs(new Set(["KeyS", "KeyC"]), target);
  assert.equal(second, target);
  assert.deepEqual(target, { forwardInput: -1, turnOrStrafeInput: 0, verticalInput: -1, boostInput: false });
});

test("aircraftControlInputs resolves conflicting keys to neutral", () => {
  assert.equal(aircraftControlInputs(new Set(["KeyW", "KeyS"])).forwardInput, 0, "W+S cancels");
  assert.equal(aircraftControlInputs(new Set(["ArrowUp", "KeyS"])).forwardInput, 0, "mixed alternatives cancel");
  assert.equal(aircraftControlInputs(new Set(["KeyA", "KeyD"])).turnOrStrafeInput, 0, "A+D cancels");
  assert.equal(aircraftControlInputs(new Set(["Space", "KeyC"])).verticalInput, 0, "Space+C cancels");
  assert.equal(aircraftControlInputs(new Set(["Space", "KeyQ"])).verticalInput, 0, "Space+Q cancels");
  assert.equal(aircraftControlInputs(new Set(["Space", "ControlLeft"])).verticalInput, 0, "Space+Ctrl cancels");
  const partial = aircraftControlInputs(new Set(["KeyW", "KeyS", "KeyA", "ShiftRight"]));
  assert.equal(partial.forwardInput, 0);
  assert.equal(partial.turnOrStrafeInput, 1, "unrelated axes are unaffected by a conflict");
  assert.equal(partial.boostInput, true, "conflict does not mask boost");
});

// The controller is instantiable without the GLB runtime: a bare Group stands in for
// the visual and empty AnimationClips with the required names satisfy the mixer map.
// The private constructor is reached through a test-only cast.
const AIRCRAFT_TEST_CLIP_NAMES = [
  "AN_Transporter_Idle_Ground",
  "AN_Transporter_Takeoff",
  "AN_Transporter_Landing",
  "AN_Transporter_Hover_Idle",
  "AN_Transporter_Flight_Cruise",
  "AN_Transporter_Flight_Boost",
];

function makeTestAircraft(options: Partial<TransporterOptions> = {}): TransporterAircraft {
  const TestCtor = TransporterAircraft as unknown as {
    new (visual: Group, animations: AnimationClip[], options: TransporterOptions): TransporterAircraft;
  };
  return new TestCtor(
    new Group(),
    AIRCRAFT_TEST_CLIP_NAMES.map((name) => new AnimationClip(name, 1, [])),
    {
      bounds: { minX: -1000, minZ: -1000, maxX: 1000, maxZ: 1000 },
      maxHeight: 400,
      groundAt: () => 100,
      waterLevelAt: () => undefined,
      startX: 0,
      startZ: 0,
      startYaw: 0,
      ...options,
    },
  );
}

test("TransporterAircraft telemetry getters report real inputs and neutral defaults", () => {
  const aircraft = makeTestAircraft();
  assert.equal(aircraft.state, "grounded");
  assert.equal(aircraft.forwardInput, 0);
  assert.equal(aircraft.verticalInput, 0);
  assert.equal(aircraft.boostInput, false);
  assert.equal(aircraft.stateTime, 0);

  // Not inside the aircraft, so KeyW cannot trigger takeoff — inputs are still recorded.
  aircraft.update(0.25, new Set(["KeyW", "ShiftLeft"]));
  assert.equal(aircraft.state, "grounded");
  assert.equal(aircraft.forwardInput, 1);
  assert.equal(aircraft.boostInput, true);
  assert.equal(aircraft.verticalInput, 0);
  assert.ok(Math.abs(aircraft.stateTime - 0.25) < 1e-9, `stateTime accumulates on ground, got ${aircraft.stateTime}`);

  aircraft.update(0.25, new Set(["Space", "KeyC"]));
  assert.equal(aircraft.forwardInput, 0, "released keys return to neutral");
  assert.equal(aircraft.verticalInput, 0, "Space+C conflict reads neutral");
  assert.equal(aircraft.boostInput, false);
  assert.ok(Math.abs(aircraft.stateTime - 0.5) < 1e-9);

  const snap = aircraft.snapshot();
  assert.equal(snap.forwardInput, aircraft.forwardInput);
  assert.equal(snap.verticalInput, aircraft.verticalInput);
  assert.equal(snap.boostInput, aircraft.boostInput);
  assert.equal(snap.stateTime, aircraft.stateTime);
});

test("stateTime resets on every state transition and counts since entry", () => {
  const aircraft = makeTestAircraft();
  aircraft.update(0.5, new Set());
  assert.ok(Math.abs(aircraft.stateTime - 0.5) < 1e-9, "grounded timer counts since spawn");

  assert.equal(aircraft.enter(), true);
  aircraft.update(0.1, new Set(["KeyW"]));
  assert.equal(aircraft.state, "takingOff");
  assert.equal(aircraft.stateTime, 0, "takeoff entry resets the clock");
  assert.equal(aircraft.forwardInput, 1);

  aircraft.update(0.4, new Set(["KeyW"]));
  assert.ok(Math.abs(aircraft.stateTime - 0.4) < 1e-9, "takeoff timer drives progress and telemetry");

  aircraft.update(AIRCRAFT_TAKEOFF_DURATION, new Set());
  assert.equal(aircraft.state, "flying");
  assert.equal(aircraft.stateTime, 0, "flying entry resets the clock");
  aircraft.update(0.3, new Set());
  assert.ok(Math.abs(aircraft.stateTime - 0.3) < 1e-9, "flying timer accumulates");

  assert.equal(aircraft.startLanding(true), true);
  assert.equal(aircraft.state, "landing");
  assert.equal(aircraft.stateTime, 0, "landing entry resets the clock");

  aircraft.update(AIRCRAFT_LANDING_DURATION, new Set());
  assert.equal(aircraft.state, "grounded");
  assert.equal(aircraft.stateTime, 0, "touchdown resets the clock");
  aircraft.update(0.2, new Set());
  assert.ok(Math.abs(aircraft.stateTime - 0.2) < 1e-9);

  aircraft.parkAt(10, 20, 0.5);
  assert.equal(aircraft.state, "grounded");
  assert.equal(aircraft.stateTime, 0, "parkAt resets the clock");
});

function airborne(options: Partial<TransporterOptions> = {}) {
  const aircraft = makeTestAircraft(options);
  aircraft.enter();
  aircraft.startTakeoff();
  for (let i = 0; i < 225; i++) aircraft.update(1 / 60, new Set());
  assert.equal(aircraft.state, "flying");
  return aircraft;
}

test("Space launch holds station, orbit does not steer, and forward flight turns both ways", () => {
  const a = airborne();
  assert.equal(a.speed, 0);
  assert.equal(a.root.position.z, 0);
  assert.equal(a.tilt, 0);
  a.orbit(true);
  a.steer(400, -100);
  a.updateCamera(1 / 60);
  assert.ok(Math.abs(a.chasePosition.x) > 10);
  a.orbit(false);
  for (let i = 0; i < 120; i++) a.update(1 / 60, new Set(["KeyW", "ShiftLeft"]));
  assert.equal(a.yaw, 0);
  assert.ok(a.boost > 0.9 && a.tilt > 1.3);
  for (const key of ["KeyA", "KeyD"]) {
    const before = a.yaw;
    for (let i = 0; i < 80; i++) a.update(1 / 60, new Set(["KeyW", key]));
    const sign = key === "KeyA" ? 1 : -1;
    assert.ok((a.yaw - before) * sign > 0.4 && a.roll * sign > 0.3);
  }
});

test("fast manual descent never rebounds or relaunches with throttle held through touchdown", () => {
  const a = airborne();
  a.setPosition(0, 132, 0);
  for (let i = 0; i < 450; i++) {
    const previous = a.root.position.y;
    a.update(1 / 60, new Set(a.state === "flying" ? ["KeyC"] : ["Space", "KeyW"]));
    assert.ok(a.root.position.y >= 100 && a.root.position.y <= previous + 1e-6);
  }
  assert.equal(a.state, "grounded");
  a.update(1 / 60, new Set());
  a.update(1 / 60, new Set(["Space"]));
  assert.equal(a.state, "takingOff");
});

test("reject a single wet/missing skid and abort before braking into water", () => {
  assert.equal(evaluateLandingSpot(0, 0, 0, () => 100, (x) => x > 2 ? 101 : undefined).reason, "over_water");
  assert.equal(evaluateLandingSpot(0, 0, 0, (x) => x < -2 ? undefined : 100, () => undefined).reason, "missing_terrain");
  const a = airborne({ waterLevelAt: (_, z) => z < -6 ? 101 : undefined });
  a.velocity.z = -24;
  assert.ok(a.startLanding());
  for (let i = 0; i < 260; i++) a.update(1 / 60, new Set());
  assert.equal(a.state, "flying");
  assert.ok(a.root.position.y > 101);
  assert.equal(a.startLanding(), false);
});

test("boost slows before the world boundary, with immediate thrust back into the world", () => {
  const a = airborne();
  let peak = 0;
  const boost = new Set(["KeyW", "ShiftLeft"]);
  for (let i = 0; i < 1000; i++) {
    const prev = a.speed;
    a.update(1 / 60, boost);
    assert.ok(a.root.position.z >= -994 && a.speed >= prev - 0.6);
    peak = Math.max(peak, a.speed);
  }
  assert.ok(peak > 94 && a.speed < 0.1);
  a.steer(Math.PI / 0.0018, 0);
  for (let i = 0; i < 130; i++) a.update(1 / 60, boost);
  assert.ok(a.velocity.z > 38 && a.root.position.z > -955);
});
