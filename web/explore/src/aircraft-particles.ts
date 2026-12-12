/** Deterministic 0..1 hash from an integer seed; stable across runs and frames. */
export function vfxHash01(seed: number): number {
  let h = Math.imul(seed | 0, 0x27d4eb2d) ^ 0x9e3779b9;
  h ^= h >>> 15;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

// ---------------------------------------------------------------------------
// Preallocated ring-buffer particle pool (pure typed-array logic, unit-tested)
// ---------------------------------------------------------------------------

export interface VfxParticlePool {
  readonly capacity: number;
  /** xyz per slot. */
  readonly pos: Float32Array;
  /** velocity xyz per slot. */
  readonly vel: Float32Array;
  readonly age: Float32Array;
  readonly life: Float32Array;
  readonly seed: Float32Array;
  /** Base quad width in metres (smoke/dust) or half-length along axis (trail). */
  readonly size0: Float32Array;
  /** Size growth over lifetime (smoke/dust) or width in metres (trail). */
  readonly auxSize: Float32Array;
  /** Spawn-strength alpha multiplier, frozen at emission time. */
  readonly alpha0: Float32Array;
  /** Spin rate for puffs; axis direction xyz for trails. */
  readonly aux: Float32Array;
  cursor: number;
  spawnedTotal: number;
}

export function createVfxPool(capacity: number): VfxParticlePool {
  if (!Number.isInteger(capacity) || capacity <= 0 || capacity > 4096) {
    throw new Error(`vfx pool capacity 1..4096 expected, got ${capacity}`);
  }
  return {
    capacity,
    pos: new Float32Array(capacity * 3),
    vel: new Float32Array(capacity * 3),
    age: new Float32Array(capacity),
    life: new Float32Array(capacity), // life 0 => dead until first spawn
    seed: new Float32Array(capacity),
    size0: new Float32Array(capacity),
    auxSize: new Float32Array(capacity),
    alpha0: new Float32Array(capacity),
    aux: new Float32Array(capacity * 3),
    cursor: 0,
    spawnedTotal: 0,
  };
}

export function vfxPoolSpawn(
  pool: VfxParticlePool,
  x: number,
  y: number,
  z: number,
  vx: number,
  vy: number,
  vz: number,
  life: number,
  size0: number,
  auxSize: number,
  alpha0: number,
  aux0: number,
  aux1: number,
  aux2: number,
): number {
  const i = pool.cursor;
  pool.cursor = (pool.cursor + 1) % pool.capacity;
  pool.spawnedTotal++;
  const i3 = i * 3;
  pool.pos[i3] = x;
  pool.pos[i3 + 1] = y;
  pool.pos[i3 + 2] = z;
  pool.vel[i3] = vx;
  pool.vel[i3 + 1] = vy;
  pool.vel[i3 + 2] = vz;
  pool.age[i] = 0;
  pool.life[i] = Math.max(life, 0.01);
  pool.seed[i] = vfxHash01(pool.spawnedTotal * 7919 + i * 104729 + 13);
  pool.size0[i] = size0;
  pool.auxSize[i] = auxSize;
  pool.alpha0[i] = alpha0;
  pool.aux[i3] = aux0;
  pool.aux[i3 + 1] = aux1;
  pool.aux[i3 + 2] = aux2;
  return i;
}

/**
 * Advances all live particles: exponential drag, a constant vertical accel
 * (buoyant smoke up, dust settling down) and a seed-stable lateral sway so
 * smoke does not rise in a perfectly straight column.
 */
export function vfxPoolStep(pool: VfxParticlePool, dt: number, drag: number, liftAccel: number, sway: number): void {
  if (dt <= 0) {
    // dt = 0 still ages nothing; particles simply hold position this frame.
    return;
  }
  const dampFactor = Math.exp(-drag * dt);
  const lift = liftAccel * dt;
  const swayDt = sway * dt;
  for (let i = 0; i < pool.capacity; i++) {
    if (pool.age[i] >= pool.life[i]) continue;
    pool.age[i] += dt;
    const i3 = i * 3;
    if (swayDt !== 0) {
      const s = pool.seed[i] * 6.2831853;
      pool.vel[i3] += Math.sin(pool.age[i] * 2.1 + s) * swayDt;
      pool.vel[i3 + 2] += Math.cos(pool.age[i] * 1.7 + s * 1.3) * swayDt;
    }
    pool.vel[i3] *= dampFactor;
    pool.vel[i3 + 1] = pool.vel[i3 + 1] * dampFactor + lift;
    pool.vel[i3 + 2] *= dampFactor;
    pool.pos[i3] += pool.vel[i3] * dt;
    pool.pos[i3 + 1] += pool.vel[i3 + 1] * dt;
    pool.pos[i3 + 2] += pool.vel[i3 + 2] * dt;
  }
}

export function vfxPoolActiveCount(pool: VfxParticlePool): number {
  let n = 0;
  for (let i = 0; i < pool.capacity; i++) if (pool.age[i] < pool.life[i]) n++;
  return n;
}

export function vfxPoolClear(pool: VfxParticlePool): void {
  pool.life.fill(0);
  pool.age.fill(0);
  pool.cursor = 0;
}
