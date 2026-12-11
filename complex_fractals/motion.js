// Motion is independent of rendering speed. Zoom tracks store log(scale), so
// interpolation and smoothing represent a constant proportional zoom speed.
export const TRACKS = ['pan', 'zoom', 'parameters'];

export function sampleTrack(samples, time) {
    if (time <= samples[0].time) return [...samples[0].value];
    if (time >= samples.at(-1).time) return [...samples.at(-1).value];
    let low = 0, high = samples.length - 1;
    while (high - low > 1) {
        const middle = (low + high) >> 1;
        if (samples[middle].time <= time) low = middle;
        else high = middle;
    }
    const a = samples[low], b = samples[high];
    const mix = (time - a.time) / (b.time - a.time);
    return a.value.map((value, i) => value + (b.value[i] - value) * mix);
}

export function addSample(track, time, value) {
    const last = track.samples.at(-1);
    const clamped = last ? Math.max(last.time, time) : time;
    const sample = { time: clamped, value: [...value] };
    if (last && last.time === clamped) track.samples[track.samples.length - 1] = sample;
    else track.samples.push(sample);
}

export function createTake(values, duration, effects = {}) {
    return {
        duration,
        loop: Boolean(effects.loop),
        tracks: Object.fromEntries(TRACKS.map(key => [key,
            { samples: [{ time: 0, value: [...values[key]] }], effects: { smooth: effects.smooth || 0 } }])),
    };
}

export function playbackDuration(take) {
    return take.loop ? take.duration * 2 : take.duration;
}

// C2-smooth ramp on the outer ends (width e) with constant speed through the
// middle. Composed with a symmetric triangle wave, it gives zero velocity and
// acceleration at the loop seam and turnaround while retracing the exact path.
function easeEnds(s, e = 0.12) {
    if (s <= 0) return 0;
    if (s >= 1) return 1;
    if (s < e) {
        const x = s / e;
        return e * x * x * x * (1 - 0.5 * x) / (1 - e);
    }
    if (s > 1 - e) {
        const x = (1 - s) / e;
        return 1 - e * x * x * x * (1 - 0.5 * x) / (1 - e);
    }
    return (s - 0.5 * e) / (1 - e);
}

export function compileTake(take) {
    const tracks = {};
    const total = playbackDuration(take);
    for (const key of TRACKS) {
        const { samples, effects } = take.tracks[key];
        // Resample in time before filtering: dense pointer events must not receive
        // more weight than quiet sections or slow frames. Gaussian smoothing is
        // evaluated once per take, rather than for each exported video frame.
        const count = Math.max(1, Math.ceil(take.duration * 120));
        const step = take.duration / count;
        const raw = Array.from({ length: count + 1 }, (_, i) => sampleTrack(samples, i * step));
        const radius = Math.ceil((effects?.smooth || 0) / step);
        const filtered = raw.map((value, i) => {
            if (!radius) return { time: i * step, value };
            const sum = value.map(() => 0);
            let weightSum = 0;
            for (let offset = -radius; offset <= radius; offset++) {
                const weight = Math.exp(-4.5 * (offset / radius) ** 2);
                const neighbor = raw[Math.max(0, Math.min(count, i + offset))];
                neighbor.forEach((component, j) => { sum[j] += component * weight; });
                weightSum += weight;
            }
            return { time: i * step, value: sum.map(component => component / weightSum) };
        });
        tracks[key] = filtered;
    }
    return time => {
        const clamped = Math.max(0, Math.min(total, time));
        let sampleTime = clamped;
        if (take.loop) {
            const p = total > 0 ? clamped / total : 0;
            const s = p <= 0.5 ? p * 2 : (1 - p) * 2;
            sampleTime = easeEnds(s) * take.duration;
        }
        return Object.fromEntries(TRACKS.map(key => [key, sampleTrack(tracks[key], sampleTime)]));
    };
}
