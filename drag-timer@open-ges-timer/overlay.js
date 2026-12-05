// The elastic cord, bob and time bubble shown while dragging.
//
// Nothing here is reactive: input stays with the panel button, which holds
// the grab. The overlay only animates toward what it is told.
//
// Motion model:
//  - The bob starts at the icon and springs out to the pointer. Once it has
//    caught up it tracks the pointer exactly, so the time shown always
//    matches where the hand is.
//  - The middle of the cord is a separate, softer mass. It lags when the bob
//    moves sideways and wobbles when it stops, which is what bends the cord.
//  - The bubble grows out of the bob on its own spring, the first time the
//    drag reaches a real duration. Its box has one fixed size for the whole
//    drag, so nothing shifts as the digits change.
//  - On release everything reels back into the icon.

import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const BOB_RADIUS = 8;
const CORD_WIDTH_AT_ICON = 1.6;
const CORD_WIDTH_AT_BOB = 4.4;
const SOCKET_RING_RADIUS = 8.5;
const SOCKET_DOT_RADIUS = 4.5;
const BUBBLE_GAP = 16;
const RETRACT_SECONDS = 0.22;
// The bend may push the cord's control point at most this fraction of the
// cord's length off the straight line, so a whip never ties a knot.
const MAX_BEND = 0.6;
const CORD_SAMPLES = 28;
const PADDING = 28;

// stiffness in 1/s², damping in 1/s (unit mass).
const CATCH_UP_SPRING = {stiffness: 900, damping: 46};
const BEND_SPRING = {stiffness: 170, damping: 12};
const BUBBLE_SPRING = {stiffness: 520, damping: 30};

const MAX_STEP = 0.004;

function stepSpring(state, target, spring, dt) {
    for (const axis of Object.keys(target)) {
        const v = `v${axis}`;
        state[v] += (spring.stiffness * (target[axis] - state[axis]) -
            spring.damping * state[v]) * dt;
        state[axis] += state[v] * dt;
    }
}

function lerp(a, b, t) {
    return a + (b - a) * t;
}

function smoothstep(t) {
    const c = Math.clamp(t, 0, 1);
    return c * c * (3 - 2 * c);
}

export class DragOverlay {
    // getAnchor(): stage position of the icon centre, read every frame
    //   because the button moves when the countdown appears.
    // floorY: the bubble never goes above this, keeping it off the top bar.
    // sizing: [{title, subtitle}], the widest texts the bubble will have to
    //   show. The bubble is sized once to fit them all.
    // manualClock: do not self-animate; the caller drives advance(). Used by
    //   the headless demo recorder so video time and animation time agree.
    constructor({getAnchor, floorY, sizing, manualClock = false}) {
        this._getAnchor = getAnchor;
        this._floorY = floorY;
        this._animate = St.Settings.get().enable_animations;
        this._armed = false;
        this._everArmed = false;
        this._retract = null;
        this._shape = null;
        this._bubbleOnLeft = true;

        const anchor = getAnchor();
        this._pointer = null;
        // How far the bob still is from the pointer; springs to zero.
        this._offset = {x: 0, y: 0, vx: 0, vy: 0};
        this._bob = {...anchor};
        this._bend = {...anchor, vx: 0, vy: 0};
        this._bubbleScale = {s: 0, vs: 0};

        this._line = new St.DrawingArea({style_class: 'drag-timer-line'});
        this._line.connect('repaint', this._repaint.bind(this));

        this._bubble = new St.BoxLayout({
            style_class: 'drag-timer-bubble',
            orientation: Clutter.Orientation.VERTICAL,
            opacity: 0,
        });
        this._duration = new St.Label({style_class: 'drag-timer-bubble-duration'});
        this._due = new St.Label({style_class: 'drag-timer-bubble-due'});
        this._bubble.add_child(this._duration);
        this._bubble.add_child(this._due);

        // Added last, so both sit above the top bar: the cord is seen
        // leaving the icon rather than emerging from under the bar.
        Main.uiGroup.add_child(this._line);
        Main.uiGroup.add_child(this._bubble);
        this._fixBubbleSize(sizing);
        this._layout();

        this._timeline = null;
        if (this._animate && !manualClock) {
            this._timeline = new Clutter.Timeline({
                actor: this._line,
                duration: 1000,
                repeat_count: -1,
            });
            this._timeline.connect('new-frame', () =>
                this.advance(Math.min(0.05, this._timeline.get_delta() / 1000)));
            this._timeline.start();
        }
    }

    // Where the bob is drawn right now (it trails the pointer briefly).
    get bob() {
        return {x: this._bob.x, y: this._bob.y};
    }

    // title is the big line; subtitle the small one under it.
    setPointer(pointer, {armed, title, subtitle}) {
        if (!this._pointer) {
            // First sight of the pointer: the bob is still at the icon.
            this._offset.x = this._bob.x - pointer.x;
            this._offset.y = this._bob.y - pointer.y;
        }
        this._pointer = {...pointer};
        this._armed = armed;
        this._everArmed ||= armed;

        this._duration.text = title;
        this._due.text = subtitle;
        if (armed)
            this._bubble.remove_style_class_name('cancel');
        else
            this._bubble.add_style_class_name('cancel');

        if (!this._animate) {
            this._offset = {x: 0, y: 0, vx: 0, vy: 0};
            this._bubbleScale.s = this._everArmed ? 1 : 0;
        }
        this._bob = {
            x: pointer.x + this._offset.x,
            y: pointer.y + this._offset.y,
        };
        if (!this._animate)
            this._layout();
    }

    // Reel back into the icon, then call onDone and destroy.
    release(onDone) {
        if (!this._animate) {
            this.destroy();
            onDone();
            return;
        }
        this._retract = {t: 0, from: this.bob, onDone};
    }

    advance(dt) {
        if (!this._line)
            return;

        const anchor = this._getAnchor();
        let done = false;

        for (let left = dt; left > 0; left -= MAX_STEP) {
            const h = Math.min(MAX_STEP, left);

            if (this._retract) {
                // Reel in at a nearly steady pace with soft ends, like a
                // yoyo running back up its string.
                const r = this._retract;
                r.t = Math.min(1, r.t + h / RETRACT_SECONDS);
                const e = lerp(r.t, smoothstep(r.t), 0.6);
                this._bob.x = lerp(r.from.x, anchor.x, e);
                this._bob.y = lerp(r.from.y, anchor.y, e);
                done = r.t >= 1;
            } else if (this._pointer) {
                stepSpring(this._offset, {x: 0, y: 0}, CATCH_UP_SPRING, h);
                this._bob.x = this._pointer.x + this._offset.x;
                this._bob.y = this._pointer.y + this._offset.y;
            }

            const mid = {
                x: (anchor.x + this._bob.x) / 2,
                y: (anchor.y + this._bob.y) / 2,
            };
            stepSpring(this._bend, mid, BEND_SPRING, h);
            const shown = this._everArmed && !this._retract;
            stepSpring(this._bubbleScale, {s: shown ? 1 : 0}, BUBBLE_SPRING, h);
        }

        if (done) {
            const {onDone} = this._retract;
            this.destroy();
            onDone();
            return;
        }
        this._layout();
    }

    // Measure the bubble with each of the widest texts, armed and not, and
    // pin it to the largest size found.
    _fixBubbleSize(samples) {
        let width = 0;
        let height = 0;
        for (const cancel of [false, true]) {
            if (cancel)
                this._bubble.add_style_class_name('cancel');
            else
                this._bubble.remove_style_class_name('cancel');
            for (const {title, subtitle} of samples) {
                this._duration.text = title;
                this._due.text = subtitle;
                width = Math.max(width, this._bubble.get_preferred_width(-1)[1]);
                height = Math.max(height, this._bubble.get_preferred_height(-1)[1]);
            }
        }
        this._bubble.remove_style_class_name('cancel');
        this._duration.text = '';
        this._due.text = '';

        this._bubbleWidth = Math.ceil(width);
        this._bubbleHeight = Math.ceil(height);
        this._bubble.set_size(this._bubbleWidth, this._bubbleHeight);
    }

    _layout() {
        const anchor = this._getAnchor();
        const bob = this._bob;
        const mid = {x: (anchor.x + bob.x) / 2, y: (anchor.y + bob.y) / 2};
        // A quadratic curve passes through its middle at the average of the
        // chord midpoint and the control point, so put the control point
        // twice as far out as the lagging mass.
        const bend = this._animate ? this._bend : mid;
        const control = {x: 2 * bend.x - mid.x, y: 2 * bend.y - mid.y};
        const reach = Math.hypot(control.x - mid.x, control.y - mid.y);
        const limit = MAX_BEND * Math.hypot(bob.x - anchor.x, bob.y - anchor.y);
        if (reach > limit && reach > 0) {
            control.x = mid.x + (control.x - mid.x) * limit / reach;
            control.y = mid.y + (control.y - mid.y) * limit / reach;
        }

        const xs = [anchor.x, bob.x, control.x];
        const ys = [anchor.y, bob.y, control.y];
        const x0 = Math.floor(Math.min(...xs) - PADDING);
        const y0 = Math.floor(Math.min(...ys) - PADDING);
        const x1 = Math.ceil(Math.max(...xs) + PADDING);
        const y1 = Math.ceil(Math.max(...ys) + PADDING);
        this._line.set_position(x0, y0);
        this._line.set_size(x1 - x0, y1 - y0);

        const local = p => ({x: p.x - x0, y: p.y - y0});
        this._shape = {
            anchor: local(anchor),
            control: local(control),
            bob: local(bob),
            shrink: this._retract ? this._retract.t : 0,
        };
        this._line.queue_repaint();

        // Bubble to the left of the bob, clear of the pointer arrow, which
        // extends down and to the right. Flip if there is no room.
        const width = this._bubbleWidth;
        const height = this._bubbleHeight;
        const gap = BOB_RADIUS + BUBBLE_GAP;
        this._bubbleOnLeft = bob.x - gap - width >= 8;
        const left = this._bubbleOnLeft ? bob.x - gap - width : bob.x + gap;
        const top = Math.clamp(bob.y - height / 2, this._floorY,
            Math.max(this._floorY, global.stage.height - height - 8));
        this._bubble.set_position(Math.round(left), Math.round(top));

        // It grows out of the bob: scale from the edge nearest to it. Once
        // the spring has all but settled, hold the scale at exactly 1 so
        // the text is not redrawn at a slightly different size each frame.
        const s = this._bubbleScale.s;
        const scale = Math.abs(s - 1) < 0.004 ? 1 : Math.max(0, s);
        this._bubble.set_pivot_point(this._bubbleOnLeft ? 1 : 0, 0.5);
        this._bubble.set_scale(scale, scale);
        this._bubble.opacity = Math.round(255 * Math.clamp(scale * 1.4 - 0.2, 0, 1));
    }

    _repaint(area) {
        const cr = area.get_context();
        const shape = this._shape;
        if (!shape) {
            cr.$dispose();
            return;
        }

        const accent = area.get_theme_node().get_foreground_color();
        const rgb = [accent.red / 255, accent.green / 255, accent.blue / 255];
        const strength = this._armed ? 1 : 0.5;
        const {anchor, control, bob} = shape;
        const bobRadius = BOB_RADIUS * lerp(1, 0.4, shape.shrink);

        // Sample the curve and measure along it.
        const points = [];
        for (let i = 0; i <= CORD_SAMPLES; i++) {
            const t = i / CORD_SAMPLES;
            const u = 1 - t;
            points.push({
                x: u * u * anchor.x + 2 * u * t * control.x + t * t * bob.x,
                y: u * u * anchor.y + 2 * u * t * control.y + t * t * bob.y,
                s: 0,
            });
        }
        for (let i = 1; i < points.length; i++) {
            points[i].s = points[i - 1].s +
                Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
        }
        const length = points.at(-1).s;

        // The cord is a filled outline rather than a stroke so that it can
        // taper: thin at the icon, thicker toward the bob, flaring into it
        // over the last stretch so the bob reads as a droplet on the cord.
        const neck = Math.min(length * 0.5, bobRadius * 2.6);
        const halfWidthAt = (s, grow) => {
            const along = length > 0 ? s / length : 1;
            const base = lerp(CORD_WIDTH_AT_ICON, CORD_WIDTH_AT_BOB, along ** 0.8) *
                lerp(1, 0.5, shape.shrink);
            const flare = neck > 0 ? smoothstep((s - (length - neck)) / neck) ** 2 : 1;
            return lerp(base, 2 * bobRadius * 0.92, flare) / 2 + grow;
        };
        const traceCord = grow => {
            const left = [];
            const right = [];
            points.forEach((p, i) => {
                const a = points[Math.max(0, i - 1)];
                const b = points[Math.min(points.length - 1, i + 1)];
                const d = Math.hypot(b.x - a.x, b.y - a.y) || 1;
                const nx = -(b.y - a.y) / d;
                const ny = (b.x - a.x) / d;
                const w = halfWidthAt(p.s, grow);
                left.push([p.x + nx * w, p.y + ny * w]);
                right.push([p.x - nx * w, p.y - ny * w]);
            });
            cr.newPath();
            cr.moveTo(...left[0]);
            left.slice(1).forEach(p => cr.lineTo(...p));
            right.reverse().forEach(p => cr.lineTo(...p));
            cr.closePath();
        };
        const traceBob = grow => {
            cr.newPath();
            cr.arc(bob.x, bob.y, bobRadius + grow, 0, 2 * Math.PI);
        };
        // Cord and bob overlap. Paint them opaque into a group and blend the
        // group once, so the overlap is neither doubled nor cancelled.
        const paintTogether = (alpha, paintShapes) => {
            cr.pushGroup();
            paintShapes();
            cr.popGroupToSource();
            cr.paintWithAlpha(alpha);
        };

        // Socket ring where the icon was.
        cr.setSourceRGBA(1, 1, 1, 0.85 * strength);
        cr.setLineWidth(1.6);
        cr.arc(anchor.x, anchor.y, SOCKET_RING_RADIUS, 0, 2 * Math.PI);
        cr.stroke();

        // Soft shadow, so the cord holds up over light windows.
        cr.save();
        cr.translate(0, 1.5);
        paintTogether(0.22 * strength, () => {
            cr.setSourceRGBA(0, 0, 0, 1);
            traceCord(1);
            cr.fill();
            traceBob(1);
            cr.fill();
        });
        cr.restore();

        // Cord and bob: fainter near the icon, solid at the bob.
        paintTogether(strength, () => {
            const fade = new Cairo.LinearGradient(anchor.x, anchor.y, bob.x, bob.y);
            fade.addColorStopRGBA(0, ...rgb, 0.6);
            fade.addColorStopRGBA(0.4, ...rgb, 0.9);
            fade.addColorStopRGBA(1, ...rgb, 1);
            traceCord(0);
            cr.setSource(fade);
            cr.fill();
            cr.setSourceRGBA(...rgb, 1);
            traceBob(0);
            cr.fill();
        });

        cr.setSourceRGBA(...rgb, strength);
        cr.arc(anchor.x, anchor.y, SOCKET_DOT_RADIUS, 0, 2 * Math.PI);
        cr.fill();

        cr.$dispose();
    }

    destroy() {
        this._timeline?.stop();
        this._timeline = null;
        this._line?.destroy();
        this._line = null;
        this._bubble?.destroy();
        this._bubble = null;
    }
}
