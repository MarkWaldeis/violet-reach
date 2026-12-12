import assert from "node:assert/strict";
import { test } from "node:test";
import { Group, Object3D, PlaneGeometry, Texture, Vector3 } from "three/webgpu";
import { AIRCRAFT_CONTACT_TIME, thrusterIntensityTarget } from "../src/aircraft-controller.ts";
import { jetContact } from "../src/aircraft-wash.ts";
import { createVfxPool, vfxHash01, vfxPoolActiveCount, vfxPoolSpawn, vfxPoolStep } from "../src/aircraft-particles.ts";
import {
  AIRCRAFT_VFX_BUDGETS,
  AIRCRAFT_VFX_DRAW_CALL_LIMIT,
  AIRCRAFT_VFX_DUST_MAX_AGL,
  AIRCRAFT_VFX_MAX_PARTICLES,
  AIRCRAFT_VFX_TRAIL_MIN_SPEED,
  AircraftVfxSystem,
  dustIntensityTarget,
  trailIntensityTarget,
  vfxBudgetFor,
  vfxBudgetTotal,
  type AircraftVfxStats,
  type AircraftVfxTelemetry,
} from "../src/aircraft-vfx.ts";

/** Minimal telemetry fixture; override per case. */
function telemetry(over: Partial<AircraftVfxTelemetry> = {}): AircraftVfxTelemetry {
  return {
    state: "grounded",
    inAircraft: false,
    roll: 0,
    speed: 0,
    verticalSpeed: 0,
    agl: 0.4,
    forwardInput: 0,
    verticalInput: 0,
    boostInput: false,
    stateTime: 0,
    landingTime: 0,
    power: 0,
    tilt: 0,
    ignition: 0,
    boost: 0,
    ...over,
  };
}

const eye = new Vector3(0, 8, 14);
function makeSystem(visual = new Group(), water = false) {
  const plate = () => ({ geometry: new PlaneGeometry(), map: new Texture() });
  return new AircraftVfxSystem({
    visual,
    plates: { aperture: plate(), flow: plate(), dust: plate() },
    groundAt: () => water ? -5 : 0,
    waterLevelAt: () => water ? 0 : undefined,
  });
}

function makeVisual() {
  const visual = new Group();
  visual.rotation.set(-Math.PI / 2, -Math.PI / 2, 0, "YXZ");
  visual.scale.setScalar(5);
  visual.position.y = 2.5;
  for (const side of [-1, 1]) {
    const pod = new Object3D();
    pod.name = side < 0 ? "nacelle_port" : "nacelle_starboard";
    pod.position.set(0.244, side * 0.61, 0.637);
    visual.add(pod);
  }
  return visual;
}

function runFrames(system: AircraftVfxSystem, t: AircraftVfxTelemetry, frames: number, dt = 1 / 60) {
  for (let i = 0; i < frames; i++) system.update(dt, t, eye);
}

const STATS_KEYS: (keyof AircraftVfxStats)[] = [
  "activeSmoke",
  "activeDust",
  "activeSpray",
  "activeTrail",
  "thrusterIntensity",
  "dustIntensity",
  "trailIntensity",
  "drawCalls",
  "triangles",
  "takeoffBursts",
  "landingBursts",
  "portDown",
  "starboardDown",
  "jetLength",
];

// ---------------------------------------------------------------------------

test("quality budgets are monotonic and within the hard particle cap", () => {
  const order = ["low", "medium", "high", "ultra"] as const;
  let prev: typeof AIRCRAFT_VFX_BUDGETS.low | undefined;
  for (const name of order) {
    const b = vfxBudgetFor(name);
    assert.ok(b.smoke > 0 && b.dust > 0 && b.samples > 0);
    if (prev) {
      assert.ok(b.smoke >= prev.smoke, `${name}.smoke ${b.smoke} >= ${prev.smoke}`);
      assert.ok(b.dust >= prev.dust, `${name}.dust ${b.dust} >= ${prev.dust}`);
      assert.ok(b.samples >= prev.samples);
    }
    prev = b;
  }
  for (const name of order) {
    assert.ok(vfxBudgetTotal(AIRCRAFT_VFX_BUDGETS[name]) <= AIRCRAFT_VFX_MAX_PARTICLES, `${name} total <= 256`);
  }
  assert.throws(() => vfxBudgetFor("banana" as never), /quality/);
});

test("thruster mapping: boost > cruise > hover > idle, grounded decays instead of snapping", () => {
  const parked = thrusterIntensityTarget(telemetry({ state: "grounded", inAircraft: false }));
  const idle = thrusterIntensityTarget(telemetry({ state: "grounded", inAircraft: true }));
  const spool = thrusterIntensityTarget(telemetry({ state: "takingOff", inAircraft: true, stateTime: 0.5 }));
  const hover = thrusterIntensityTarget(telemetry({ state: "flying", inAircraft: true }));
  const cruise = thrusterIntensityTarget(
    telemetry({ state: "flying", inAircraft: true, forwardInput: 1, speed: 52 }),
  );
  const boost = thrusterIntensityTarget(
    telemetry({ state: "flying", inAircraft: true, forwardInput: 1, speed: 96, boostInput: true, boost: 1 }),
  );
  assert.equal(parked, 0);
  assert.ok(idle > 0 && idle < 0.3, `idle ${idle}`);
  assert.ok(spool > 0.9, `takeoff spool ${spool} should be clearly visible`);
  assert.ok(hover > idle, `hover ${hover} > idle ${idle}`);
  assert.ok(cruise > hover, `cruise ${cruise} > hover ${hover}`);
  assert.ok(boost > cruise, `boost ${boost} > cruise ${cruise}`);
  assert.ok(boost <= 1.25);

  // Landing spools down progressively instead of dropping to idle instantly.
  const landEarly = thrusterIntensityTarget(
    telemetry({ state: "landing", inAircraft: true, forwardInput: 1, speed: 30, stateTime: 0.2 }),
  );
  const landLate = thrusterIntensityTarget(telemetry({ state: "landing", inAircraft: true, landingTime: 3.1 }));
  assert.ok(landEarly > landLate, `landing ${landEarly} -> ${landLate}`);
  assert.ok(landLate > 0, "touchdown still has residual power");

  const flare = thrusterIntensityTarget(telemetry({ state: "landing", inAircraft: true, landingTime: 2.6 }));
  assert.ok(flare > landEarly && flare > 0.8);
});

test("downwash dust only near the ground and only while powered", () => {
  const far = dustIntensityTarget(telemetry({ state: "flying", inAircraft: true, agl: 60 }), 1);
  const none = dustIntensityTarget(telemetry({ state: "flying", inAircraft: true, agl: null }), 1);
  const high = dustIntensityTarget(telemetry({ state: "takingOff", inAircraft: true, agl: AIRCRAFT_VFX_DUST_MAX_AGL + 1 }), 1);
  assert.equal(far, 0);
  assert.equal(none, 0);
  assert.equal(high, 0);

  const low = dustIntensityTarget(telemetry({ state: "takingOff", inAircraft: true, agl: 3 }), 1);
  const mid = dustIntensityTarget(telemetry({ state: "takingOff", inAircraft: true, agl: 9 }), 1);
  assert.ok(low > mid && mid > 0, `dust fades with agl: ${low} > ${mid}`);
  const parked = dustIntensityTarget(telemetry({ state: "grounded", inAircraft: false, agl: 0.4 }), 0.5);
  assert.equal(parked, 0, "empty parked transporter raises no dust");
  const parkedSeated = dustIntensityTarget(telemetry({ state: "grounded", inAircraft: true, agl: 0.4 }), 0.5);
  assert.equal(parkedSeated, 0, "seated idle transporter raises no dust (idle glow only)");
  const landing = dustIntensityTarget(
    telemetry({ state: "landing", inAircraft: true, agl: 4, verticalSpeed: -4 }),
    0.8,
  );
  assert.ok(landing > 0.3, `landing downwash ${landing}`);
});

test("trail demand starts in cruise and grows with boost/bank", () => {
  const slow = trailIntensityTarget(telemetry({ state: "flying", inAircraft: true, speed: 30 }));
  const onset = trailIntensityTarget(
    telemetry({ state: "flying", inAircraft: true, speed: AIRCRAFT_VFX_TRAIL_MIN_SPEED + 20 }),
  );
  const boost = trailIntensityTarget(
    telemetry({ state: "flying", inAircraft: true, speed: 96, boostInput: true, roll: 0.5 }),
  );
  assert.equal(slow, 0);
  assert.ok(onset > 0 && onset < 0.7, `trail onset ${onset} stays subtle`);
  assert.ok(boost > onset && boost <= 1.3, `boost trail ${boost}`);
  const grounded = trailIntensityTarget(telemetry({ state: "grounded", inAircraft: true, speed: 80 }));
  assert.equal(grounded, 0);
});

test("particle pool recycles as a stable ring buffer without NaN or leaks", () => {
  const pool = createVfxPool(8);
  // Spawn far more than capacity across several steps.
  for (let step = 0; step < 40; step++) {
    for (let k = 0; k < 5; k++) {
      vfxPoolSpawn(pool, step, k, -step, 1, 0.5, -1, 0.35, 1, 0.5, 0.5, 0, 0, 0);
    }
    vfxPoolStep(pool, 1 / 30, 1.0, 0.1, 0.2);
  }
  assert.ok(vfxPoolActiveCount(pool) <= pool.capacity);
  assert.equal(pool.cursor, (40 * 5) % pool.capacity);
  for (let i = 0; i < pool.capacity; i++) {
    for (let c = 0; c < 3; c++) {
      assert.ok(Number.isFinite(pool.pos[i * 3 + c]), `pos[${i}] finite`);
      assert.ok(Number.isFinite(pool.vel[i * 3 + c]), `vel[${i}] finite`);
    }
    assert.ok(pool.age[i] >= 0 && pool.life[i] >= 0);
    assert.ok(pool.age[i] < pool.life[i] || pool.life[i] > 0);
  }
  // Everything dies out eventually.
  for (let i = 0; i < 60; i++) vfxPoolStep(pool, 1 / 30, 1.0, 0, 0);
  assert.equal(vfxPoolActiveCount(pool), 0);
});

test("hash is deterministic and uniform in [0,1)", () => {
  assert.equal(vfxHash01(42), vfxHash01(42));
  assert.notEqual(vfxHash01(1), vfxHash01(2));
  for (let i = 0; i < 200; i++) {
    const v = vfxHash01(i * 2654435761 + 97);
    assert.ok(v >= 0 && v < 1, `hash ${v} in range`);
  }
});

// ---------------------------------------------------------------------------

test("exhaust follows the animated pod rather than the static skinned mesh", () => {
  assert.throws(() => makeSystem(), /nacelle_port/);
  const visual = makeVisual(), system = makeSystem(visual);
  const hover = telemetry({ state: "flying", inAircraft: true, power: 0.56 });
  runFrames(system, hover, 2);
  assert.ok(system.stats().portDown > 0.99);
  visual.getObjectByName("nacelle_port")!.rotation.y = -Math.PI / 2;
  runFrames(system, hover, 2);
  assert.ok(Math.abs(system.stats().portDown) < 0.01);
  assert.ok(system.stats().starboardDown > 0.99);
  system.dispose();
  assert.equal(visual.getObjectByName("vfx_socket_port"), undefined);
});

test("jet impact follows the slope and stops at the waterline; aft jets never raise dust", () => {
  const point = new Vector3(0, 4, 0), hit = new Vector3();
  const dir = new Vector3(0.6, -0.8, 0);
  const slope = (x: number) => x * 0.2;
  jetContact(point, dir, slope, () => undefined, hit);
  assert.ok(Math.abs(hit.y - slope(hit.x)) < 0.02);
  assert.equal(jetContact(point, dir, slope, () => 2, hit), 2.5);
  assert.equal(hit.y, 2);
  assert.equal(jetContact(point, new Vector3(0, 0, 1), slope, () => 2, hit), Infinity);
  const system = makeSystem(makeVisual(), true);
  runFrames(system, telemetry({ state: "flying", inAircraft: true, power: 0.75 }), 60);
  assert.equal(system.stats().activeDust, 0);
  assert.ok(system.stats().activeSpray > 10);
  system.dispose();
});

test("system update drives thruster, smoke, dust and trail end-to-end", () => {
  const visual = makeVisual(), system = makeSystem(visual);

  // Parked and empty: essentially nothing.
  runFrames(system, telemetry(), 30);
  let s = system.stats();
  assert.equal(s.activeSmoke, 0);
  assert.equal(s.activeDust, 0);
  assert.ok(s.thrusterIntensity < 0.02);

  // Takeoff: one burst, spooling thruster, ground dust while low.
  const takingOff = telemetry({ state: "takingOff", inAircraft: true, agl: 2.5, verticalSpeed: 3, stateTime: 0, power: 0.9 });
  for (let i = 0; i < 90; i++) {
    takingOff.stateTime = i / 60;
    system.update(1 / 60, takingOff, eye);
  }
  s = system.stats();
  assert.equal(s.takeoffBursts, 1, "exactly one takeoff burst over 90 frames");
  assert.ok(s.thrusterIntensity > 0.8, `spooled ${s.thrusterIntensity}`);
  assert.ok(s.activeSmoke > 0, "smoke while lifting off");
  assert.ok(s.activeDust > 0, "downwash dust at low agl");
  assert.ok(s.drawCalls <= AIRCRAFT_VFX_DRAW_CALL_LIMIT);
  assert.ok(s.triangles <= 1600);

  // Cruise with boost: trails appear above the speed threshold.
  const cruise = telemetry({
    state: "flying",
    inAircraft: true,
    agl: 120,
    speed: 90,
    power: 1, boost: 1, tilt: 1.38,
    forwardInput: 1,
    boostInput: true,
    roll: 0.4,
  });
  for (let i = 0; i < 120; ++i) {
    visual.position.z -= 1.5;
    eye.z = visual.position.z + 14;
    system.update(1 / 60, cruise, eye);
  }
  eye.z = 14;
  s = system.stats();
  assert.equal(s.takeoffBursts, 1, "no extra burst while flying");
  assert.ok(s.activeTrail > 0, "wisps at boost speed");
  assert.ok(s.activeDust <= 20, "little/no dust at high agl");

  // Landing transition into touchdown.
  const landing = telemetry({ state: "landing", inAircraft: true, agl: 5, speed: 8, stateTime: 0, power: 0.5 });
  for (let i = 0; i < 200; i++) {
    landing.stateTime = landing.landingTime = i / 60;
    landing.agl = Math.max(0.3, 5 - i * 0.03);
    system.update(1 / 60, landing, eye);
    assert.equal(system.stats().landingBursts, landing.landingTime >= AIRCRAFT_CONTACT_TIME ? 1 : 0);
  }
  runFrames(system, telemetry({ state: "grounded", inAircraft: true, agl: 0.4 }), 5);
  s = system.stats();
  assert.equal(s.landingBursts, 1, "exactly one touchdown burst");

  // Aftermath: emission stops, existing particles fade out, thruster decays.
  const residualSmoke = s.activeSmoke;
  runFrames(system, telemetry({ state: "grounded", inAircraft: false, agl: 0.4 }), 240);
  const s2 = system.stats();
  assert.ok(s2.thrusterIntensity < 0.05, `glow decayed ${s2.thrusterIntensity}`);
  assert.ok(s2.activeSmoke === 0 || s2.activeSmoke < residualSmoke, "smoke faded out");
  assert.ok(s2.activeDust === 0, "dust settled");
  assert.ok(s2.activeTrail === 0, "trail gone");

  system.dispose();
});

test("stats() returns exactly the contract fields as numbers", () => {
  const system = makeSystem(makeVisual());
  runFrames(system, telemetry({ state: "flying", inAircraft: true, speed: 60, forwardInput: 1, agl: 30 }), 30);
  const s = system.stats();
  assert.deepEqual(Object.keys(s).sort(), [...STATS_KEYS].sort());
  for (const key of STATS_KEYS) {
    assert.equal(typeof s[key], "number", `${key} is a number`);
    assert.ok(Number.isFinite(s[key]), `${key} finite`);
  }
  system.dispose();
});

test("reset() clears particles/intensities and the system updates again", () => {
  const system = makeSystem(makeVisual());
  runFrames(system, telemetry({ state: "takingOff", inAircraft: true, agl: 3, stateTime: 1, power: 1 }), 60);
  const before = system.stats();
  assert.ok(before.activeSmoke + before.activeDust > 0);
  assert.ok(before.takeoffBursts === 1);

  system.reset();
  const cleared = system.stats();
  assert.equal(cleared.activeSmoke, 0);
  assert.equal(cleared.activeDust, 0);
  assert.equal(cleared.activeTrail, 0);
  assert.equal(cleared.thrusterIntensity, 0);
  assert.equal(cleared.dustIntensity, 0);
  assert.equal(cleared.trailIntensity, 0);

  // Re-runnable after reset; the takeoff transition counts again.
  runFrames(system, telemetry({ state: "takingOff", inAircraft: true, agl: 3, stateTime: 1, power: 1 }), 60);
  const again = system.stats();
  assert.ok(again.activeSmoke + again.activeDust > 0, "emission resumes after reset");
  assert.equal(again.takeoffBursts, 1);
  system.dispose();
});

test("update tolerates dt=0 and large dt without NaN or runaway spawn", () => {
  const system = makeSystem(makeVisual());
  const flying = telemetry({
    state: "flying",
    inAircraft: true,
    speed: 96,
    forwardInput: 1,
    boostInput: true,
    agl: 5,
    power: 1, boost: 1,
  });
  system.update(0, flying, eye);
  system.update(-1, flying, eye);
  for (let i = 0; i < 10; i++) system.update(0.5, flying, eye); // dt clamps to 0.05
  const s = system.stats();
  for (const key of STATS_KEYS) assert.ok(Number.isFinite(s[key]), `${key} finite`);
  assert.ok(s.activeSmoke <= AIRCRAFT_VFX_BUDGETS.high.smoke);
  assert.ok(s.activeDust <= AIRCRAFT_VFX_BUDGETS.high.dust);
  assert.ok(s.activeTrail <= 2);
  system.dispose();
});
