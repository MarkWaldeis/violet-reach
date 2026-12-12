/** One continuous turbine bed. Changing thrust retunes the filters, not the playback loop. */
export function createFlightAudio(ctx: AudioContext) {
  const master = ctx.createGain();
  master.gain.value = 0;
  master.connect(ctx.destination);

  const air = ctx.createBuffer(2, ctx.sampleRate * 4, ctx.sampleRate);
  for (let channel = 0; channel < 2; channel++) {
    const samples = air.getChannelData(channel);
    for (let i = 0; i < samples.length; i++) samples[i] = Math.random() * 2 - 1;
  }
  const noise = ctx.createBufferSource();
  noise.buffer = air;
  noise.loop = true;

  function band(hz: number, q: number, level: number) {
    const filter = ctx.createBiquadFilter();
    filter.type = "bandpass";
    filter.frequency.value = hz;
    filter.Q.value = q;
    const gain = ctx.createGain();
    gain.gain.value = level;
    noise.connect(filter).connect(gain).connect(master);
    return filter.frequency;
  }
  const rumble = band(70, 0.82, 1.45);
  const wash = band(340, 0.63, 0.36);
  const spool = band(490, 11, 0.18);
  const wind = band(1300, 0.9, 0.055);
  const fan = ctx.createOscillator();
  const hum = ctx.createGain();
  hum.gain.value = 0.066;
  fan.connect(hum).connect(master);
  fan.start();
  noise.start();

  let onPads = false;
  return {
    update(flight: { power: number; boost: number; speed: number }, contact: boolean, muted: boolean) {
      if (ctx.state !== "running") return;
      const now = ctx.currentTime;
      const { power, boost, speed } = flight;
      if (contact && !onPads) {
        const impact = ctx.createOscillator();
        const gain = ctx.createGain();
        impact.frequency.setValueAtTime(97, now).exponentialRampToValueAtTime(30, now + 0.19);
        gain.gain.setValueAtTime(0, now).linearRampToValueAtTime(0.35, now + 0.013)
          .exponentialRampToValueAtTime(0.001, now + 0.36);
        impact.connect(gain).connect(master);
        impact.start();
        impact.stop(now + 0.37);
      }
      onPads = contact;
      master.gain.setTargetAtTime(muted ? 0 : 0.048 + power * 0.54 + boost * 0.07, now, 0.07);
      fan.frequency.setTargetAtTime(33 + power * 29 + boost * 11, now, 0.18);
      rumble.setTargetAtTime(58 + power * 35, now, 0.1);
      wash.setTargetAtTime(170 + power * 440 + boost * 320, now, 0.16);
      spool.setTargetAtTime(165 + power * 368 + boost * 200, now, 0.26);
      wind.setTargetAtTime(410 + speed * 19.3, now, 0.2);
    },
    silence() {
      master.gain.setTargetAtTime(0, ctx.currentTime, 0.05);
    },
    stop() {
      master.gain.setTargetAtTime(0, ctx.currentTime, 0.06);
      noise.stop(ctx.currentTime + 0.42);
      fan.stop(ctx.currentTime + 0.42);
      noise.onended = () => master.disconnect();
    },
  };
}
