// Pure helpers: no shell imports, so this file can be checked with plain gjs.

// The drag is split into zones. Each step of the drag adds `step` minutes
// until the running total reaches `upTo`, then the next zone takes over.
// Short timers get one-minute precision; long ones stay reachable on screen.
export const ZONES = [
    {upTo: 30, step: 1},
    {upTo: 120, step: 5},
    {upTo: 480, step: 15},
    {upTo: 1440, step: 30},
    {upTo: Infinity, step: 60},
];

// How many steps of the scale it takes to reach maxMinutes.
export function stepsToReach(maxMinutes) {
    let steps = 0;
    let minutes = 0;

    for (const zone of ZONES) {
        const top = Math.min(zone.upTo, maxMinutes);
        if (top <= minutes)
            break;
        steps += Math.ceil((top - minutes) / zone.step);
        minutes = top;
    }

    return steps;
}

// `span` pixels of drag cover the whole scale, from zero to maxMinutes.
// The steps are equally long on screen, so the scale is finer for short
// timers than for long ones.
export function distanceToMinutes(distance, span, maxMinutes) {
    const total = stepsToReach(maxMinutes);
    if (!(span > 0) || total === 0)
        return 0;

    let steps = Math.floor(Math.max(0, distance) * total / span);
    let minutes = 0;

    for (const zone of ZONES) {
        const zoneSteps = Math.ceil((Math.min(zone.upTo, maxMinutes) - minutes) / zone.step);
        const used = Math.min(steps, zoneSteps);
        minutes = Math.min(maxMinutes, minutes + used * zone.step);
        steps -= used;
        if (steps <= 0 || minutes >= maxMinutes)
            break;
    }

    return minutes;
}

export function formatDuration(minutes) {
    if (minutes < 1)
        return `${Math.round(minutes * 60)} s`;

    const h = Math.floor(minutes / 60);
    const m = Math.round(minutes % 60);

    if (h === 0)
        return `${m} min`;
    if (m === 0)
        return `${h} h`;
    return `${h} h ${m} min`;
}

export function formatCountdown(seconds) {
    const total = Math.max(0, Math.ceil(seconds));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = n => String(n).padStart(2, '0');

    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}
