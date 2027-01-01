/** @jsxRuntime classic */
/** @jsx h */
import { h } from "../core/jsx.ts"
import { passthroughAttrsToElement } from "../core/velotype.ts"
import type { ChildrenAttr, FunctionComponent, IdAttr, RenderableElements, StylePassthroughAttrs } from "../core/velotype.ts"
import { mountStyles } from "../core/styles.ts"
import { themeOptions, type ThemeSymbol } from "../core/theme-options.ts"
import { Glyphs, glyphElement } from "../core/glyphs.ts"
import { isPlainClick } from "../core/history.ts"
import { cancelExit, MOTION_EASE, MOTION_MS, motionReduced, playExit } from "../core/motion.ts"

/**
 * Options to customize the `<Lightbox/>` Theme
 */
export const LightboxThemeOptions: {
    /** Content of the corner close button. Defaults to `CommonThemeOptions.closeSymbol` */
    closeSymbol: ThemeSymbol
    /** Content of the zoom in button: `Glyphs.zoomIn`, a magnifying glass with a plus. Only the lightbox draws this, so it stays local */
    zoomInSymbol: ThemeSymbol
    /** Content of the zoom out button: `Glyphs.zoomOut`, the glass with a minus */
    zoomOutSymbol: ThemeSymbol
} = themeOptions({closeSymbol: "closeSymbol"}, {
    zoomInSymbol: function() {return glyphElement(Glyphs.zoomIn, 1)},
    zoomOutSymbol: function() {return glyphElement(Glyphs.zoomOut, 1)}
})

/**
 * What `openLightbox()` shows
 */
export type LightboxOptionsType = {
    /** The picture to show */
    src: string
    /** The picture's alternative text */
    alt?: string
    /**
     * Accessible name for the close button, which shows only `LightboxThemeOptions.closeSymbol`.
     * No default - the library doesn't assume a language
     */
    closeLabel?: string
    /** Accessible name for the zoom in button. No default */
    zoomInLabel?: string
    /** Accessible name for the zoom out button. No default */
    zoomOutLabel?: string
    /** The thumbnail on the page: the picture grows from it, and goes back to it when closed. Without one it fades in */
    from?: HTMLElement
}

/**
 * Attrs type for `<Lightbox/>` Component
 */
export type LightboxAttrsType = Omit<LightboxOptionsType, "from"> & IdAttr & StylePassthroughAttrs & ChildrenAttr

/** How much closer a click on the picture looks */
const CLICK_ZOOM = 2
/** What a press of a zoom button, or + and -, multiplies the size by */
const STEP_ZOOM = 1.5
/** The closest look is at least this many times the fitted size - more when the picture has the pixels */
const MAX_ZOOM = 3
/** How far a pinch can shrink the picture before it springs back to fitted */
const PINCH_MIN = 0.7
/** A press that moves further than this, in px, is a drag to look around, not a click to zoom */
const DRAG_SLOP = 4
/** A second click this soon, in ms, is a double-click's and doesn't undo the first */
const DOUBLE_CLICK_MS = 350
/** A fitted picture swiped this far up or down, in px, or let go this fast, in px a ms, closes */
const DISMISS_DISTANCE = 90
const DISMISS_SPEED = 0.5
/** How long a flung picture coasts, and how far in ms of its speed */
const COAST_MS = 600
const COAST_REACH = 250
const COAST_EASE = "cubic-bezier(0.2,0.8,0.2,1)"
/** How far an arrow key moves a zoomed picture, in px */
const ARROW_STEP = 80
/** The space around a fitted picture, in px: the controls sit in the top one */
const PAD_X = 12
const PAD_Y = 64
/** The picture's rounded corners, in px */
const RADIUS = 4

let areLightboxStylesMounted = false

function mountLightboxStyles() {
    if (areLightboxStylesMounted) {return}
    areLightboxStylesMounted = true
    mountStyles(`
.vtd-lightbox-trigger{display:inline-block;cursor:zoom-in;}
.vtd-lightbox{
position:fixed;
inset:0;
width:100vw;
height:100vh;
height:100dvh;
max-width:none;
max-height:none;
margin:0;
padding:0;
box-sizing:border-box;
border:none;
background:transparent;
overflow:hidden;
overscroll-behavior:contain;
touch-action:none;
}
.vtd-lightbox::backdrop{background:transparent;}
.vtd-lightbox-shade{position:absolute;inset:0;background:rgba(0,0,0,0.85);pointer-events:none;}
.vtd-lightbox-stage{position:absolute;inset:0;overflow:hidden;cursor:zoom-out;}
.vtd-lightbox-image{position:absolute;top:0;left:0;max-width:none;max-height:none;transform-origin:0 0;border-radius:${RADIUS}px;cursor:zoom-in;user-select:none;-webkit-user-select:none;-webkit-user-drag:none;-webkit-touch-callout:none;}
.vtd-lightbox-zoomed .vtd-lightbox-image{cursor:grab;}
.vtd-lightbox-dragging .vtd-lightbox-image{cursor:grabbing;}
.vtd-lightbox-closing{pointer-events:none;}
.vtd-lightbox-controls{position:absolute;top:0.75rem;inset-inline-end:0.75rem;display:flex;gap:0.5rem;}
.vtd-lightbox-control{
display:flex;
align-items:center;
justify-content:center;
width:2.75rem;
height:2.75rem;
padding:0;
border:none;
border-radius:50%;
background:rgba(255,255,255,0.9);
color:#000;
font:inherit;
font-size:1.1rem;
cursor:pointer;
}
.vtd-lightbox-control[aria-disabled="true"]{opacity:0.5;cursor:default;}
.vtd-lightbox-control:focus-visible{outline:2px solid #fff;outline-offset:2px;}
.vtd-lightbox-control .vtd-icon{height:1.6em;margin-block:-0.3em;}
.vtd-lightbox-control .vtd-icon path{stroke-width:1.6;}
`, "vtd/Lightbox")
}

/** Where the picture's top left corner is on the stage, in px, and its size in terms of its fitted one */
type View = {x: number, y: number, scale: number}

type Point = {x: number, y: number}

/** An accessible name, or none */
function setLabel(element: HTMLElement, label: string | undefined) {
    if (label) {
        element.setAttribute("aria-label", label)
    } else {
        element.removeAttribute("aria-label")
    }
}

function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value))
}

const CLOSING = "vtd-lightbox-closing"

/**
 * The one dialog every Lightbox on the page shares. The picture is laid out at its fitted size and
 * moved and zoomed by a transform alone. `#view` is where it's heading: a motion is an animation
 * toward a transform that's already set, so nothing waits for one to finish.
 */
class Viewer {
    readonly #shade: HTMLDivElement = <div class="vtd-lightbox-shade"></div>
    readonly #image: HTMLImageElement = <img class="vtd-lightbox-image" alt="" draggable="false"/>
    readonly #stage: HTMLDivElement = <div class="vtd-lightbox-stage">{this.#image}</div>
    readonly #zoomOut: HTMLButtonElement = <button type="button" class="vtd-lightbox-control vtd-lightbox-zoom-out"><LightboxThemeOptions.zoomOutSymbol/></button>
    readonly #zoomIn: HTMLButtonElement = <button type="button" class="vtd-lightbox-control vtd-lightbox-zoom-in"><LightboxThemeOptions.zoomInSymbol/></button>
    readonly #close: HTMLButtonElement = <button type="button" class="vtd-lightbox-control vtd-lightbox-close" autofocus><LightboxThemeOptions.closeSymbol/></button>
    readonly #controls: HTMLDivElement = <div class="vtd-lightbox-controls">{this.#zoomOut}{this.#zoomIn}{this.#close}</div>
    readonly #dialog: HTMLDialogElement = <dialog class="vtd-lightbox">{this.#shade}{this.#stage}{this.#controls}</dialog>

    #view: View = {x: 0, y: 0, scale: 1}
    /** The picture's size at scale 1 */
    #fitted = {width: 0, height: 0}
    #from: HTMLElement | undefined
    /** Waiting for the picture, to show it once its size is known */
    #waiting = false

    /** The pointers down on the stage, by id */
    readonly #pointers = new Map<number, Point>()
    /** Whether this press has become a drag or a pinch, so the click that ends it isn't one */
    #moved = false
    /** Where the press began, and the view then */
    #press: {at: Point, view: View} | undefined
    /** Two fingers' distance and middle when the pinch began, and the view then */
    #pinch: {distance: number, middle: Point, view: View} | undefined
    /** The last moments of a drag, for its speed when let go */
    #trail: {x: number, y: number, time: number}[] = []
    #clickedAt = -Infinity
    /** A Safari trackpad pinch's scale when it began */
    #gestureScale = 1

    constructor() {
        mountLightboxStyles()
        this.#close.addEventListener("click", () => this.close())
        this.#zoomIn.addEventListener("click", () => this.#zoomBy(STEP_ZOOM))
        this.#zoomOut.addEventListener("click", () => this.#zoomBy(1 / STEP_ZOOM))
        this.#image.addEventListener("load", () => { if (this.#waiting) {this.#arrive()} })
        this.#dialog.addEventListener("click", event => this.#clicked(event))
        this.#dialog.addEventListener("cancel", event => {
            if (!event.cancelable) {return}
            event.preventDefault()
            this.close()
        })
        this.#dialog.addEventListener("close", () => this.#closed())
        this.#dialog.addEventListener("keydown", event => this.#key(event))
        this.#stage.addEventListener("pointerdown", event => this.#down(event))
        this.#stage.addEventListener("pointermove", event => this.#move(event))
        this.#stage.addEventListener("pointerup", event => this.#up(event))
        this.#stage.addEventListener("pointercancel", event => this.#up(event))
        this.#stage.addEventListener("wheel", event => this.#wheel(event), {passive: false})
        // Safari on a Mac says a trackpad pinch this way, where other browsers send a wheel with ctrl
        this.#stage.addEventListener("gesturestart", event => {
            event.preventDefault()
            this.#gestureScale = this.#settledView().scale
        })
        this.#stage.addEventListener("gesturechange", event => {
            event.preventDefault()
            if (this.#pointers.size > 0) {return}
            const gesture = event as Event & {scale: number, clientX: number, clientY: number}
            this.#show(this.#clamped(this.#zoomedTo(this.#gestureScale * gesture.scale, {x: gesture.clientX, y: gesture.clientY})))
        })
        document.body.append(this.#dialog)
    }

    open(options: LightboxOptionsType) {
        cancelExit(this.#dialog, CLOSING)
        this.#stopMotion()
        this.#from = options.from
        this.#image.src = options.src
        this.#image.alt = options.alt ?? ""
        setLabel(this.#close, options.closeLabel)
        setLabel(this.#zoomIn, options.zoomInLabel)
        setLabel(this.#zoomOut, options.zoomOutLabel)
        if (!this.#dialog.open) {this.#dialog.showModal()}
        globalThis.addEventListener("resize", this.#resized)
        this.#fade(0, 1)
        // The thumbnail is usually the same picture, so its shape is known before this one loads
        const known = this.#image.naturalWidth > 0 || (this.#from instanceof HTMLImageElement && this.#from.naturalWidth > 0)
        this.#waiting = !known
        this.#image.style.visibility = known ? "" : "hidden"
        if (known) {this.#arrive()}
    }

    /** Shows the picture fitted, growing from the thumbnail it was opened from */
    #arrive() {
        this.#waiting = false
        this.#image.style.visibility = ""
        this.#fit()
        this.#show(this.#clamped({x: 0, y: 0, scale: 1}))
        if (motionReduced()) {return}
        const start = this.#atThumbnail()
        const end = {transform: this.#image.style.transform, clipPath: `inset(0px 0px round ${RADIUS}px)`, opacity: 1}
        this.#image.animate([start ?? {...this.#shrunk(), opacity: 0}, end], {duration: MOTION_MS, easing: MOTION_EASE})
    }

    /** Closes once the picture has gone back to its thumbnail - or faded, when that's off the screen */
    close() {
        if (!this.#dialog.open || this.#dialog.classList.contains(CLOSING)) {return}
        if (!motionReduced()) {
            const now = getComputedStyle(this.#image)
            const start = {transform: now.transform, clipPath: `inset(0px 0px round ${RADIUS}px)`, opacity: 1}
            const end = this.#atThumbnail() ?? {...this.#shrunk(), opacity: 0}
            const shade = Number(getComputedStyle(this.#shade).opacity)
            this.#stopMotion()
            this.#image.animate([start, end], {duration: MOTION_MS, easing: MOTION_EASE, fill: "forwards"})
            this.#fade(shade, 0)
        }
        playExit(this.#dialog, CLOSING, () => this.#dialog.close())
    }

    #closed() {
        globalThis.removeEventListener("resize", this.#resized)
        this.#stopMotion()
        this.#pointers.clear()
        this.#press = this.#pinch = undefined
        this.#waiting = false
        this.#from = undefined
        this.#shade.style.opacity = ""
        this.#dialog.classList.remove("vtd-lightbox-zoomed", "vtd-lightbox-dragging")
    }

    #fade(from: number, to: number) {
        if (motionReduced()) {return}
        for (const element of [this.#shade, this.#controls]) {
            element.animate([{opacity: from}, {opacity: to}], {duration: MOTION_MS, easing: MOTION_EASE, fill: to === 0 ? "forwards" : "none"})
        }
    }

    #stopMotion() {
        for (const element of [this.#image, this.#shade, this.#controls]) {
            for (const motion of element.getAnimations()) {motion.cancel()}
        }
    }

    /** The picture over its thumbnail, cut to it where that shows only part - or nothing, when it can't be seen */
    #atThumbnail(): {transform: string, clipPath: string, opacity: number} | undefined {
        const box = this.#from?.isConnected ? this.#from.getBoundingClientRect() : undefined
        const {width, height} = this.#fitted
        if (!box || !box.width || !box.height || box.bottom < 0 || box.right < 0 || box.top > innerHeight || box.left > innerWidth) {return undefined}
        const scale = Math.max(box.width / width, box.height / height)
        const cutX = Math.max(0, (width - box.width / scale) / 2)
        const cutY = Math.max(0, (height - box.height / scale) / 2)
        const radius = (parseFloat(getComputedStyle(this.#from!).borderTopLeftRadius) || 0) / scale
        return {transform: this.#transform({x: box.left - cutX * scale, y: box.top - cutY * scale, scale}), clipPath: `inset(${cutY}px ${cutX}px round ${radius}px)`, opacity: 1}
    }

    /** A little smaller than it is, about its middle */
    #shrunk(): {transform: string} {
        const {x, y, scale} = this.#view
        const {width, height} = this.#fitted
        return {transform: this.#transform({x: x + width * scale * 0.05, y: y + height * scale * 0.05, scale: scale * 0.9})}
    }

    #transform({x, y, scale}: View): string {
        return `translate(${x}px, ${y}px) scale(${scale})`
    }

    #pads(): Point {
        return {x: PAD_X, y: Math.min(PAD_Y, this.#stage.clientHeight * 0.1)}
    }

    /** Sizes the picture to fit the stage, never larger than its own pixels */
    #fit() {
        const thumbnail = this.#from instanceof HTMLImageElement ? this.#from : undefined
        const pads = this.#pads()
        const width = this.#stage.clientWidth - pads.x * 2, height = this.#stage.clientHeight - pads.y * 2
        const own = {width: this.#image.naturalWidth || thumbnail?.naturalWidth || width, height: this.#image.naturalHeight || thumbnail?.naturalHeight || height}
        const by = Math.min(1, width / own.width, height / own.height)
        this.#fitted = {width: own.width * by, height: own.height * by}
        this.#image.style.width = `${this.#fitted.width}px`
        this.#image.style.height = `${this.#fitted.height}px`
    }

    readonly #resized = () => {
        if (this.#waiting) {return}
        this.#fit()
        this.#show(this.#clamped(this.#view))
    }

    #maxScale(): number {
        return Math.max(MAX_ZOOM, this.#image.naturalWidth / this.#fitted.width)
    }

    /** The view with its scale in range, and no edge pulled further in than it has to be */
    #clamped(view: View): View {
        const scale = clamp(view.scale, 1, this.#maxScale())
        const pads = this.#pads()
        const held = (at: number, size: number, room: number, pad: number) => size <= room - pad * 2 ? (room - size) / 2 : clamp(at, room - pad - size, pad)
        return {scale, x: held(view.x, this.#fitted.width * scale, this.#stage.clientWidth, pads.x), y: held(view.y, this.#fitted.height * scale, this.#stage.clientHeight, pads.y)}
    }

    /** The view at another scale, with what's under `at` staying there */
    #zoomedTo(scale: number, at: Point, view: View = this.#view): View {
        const to = clamp(scale, PINCH_MIN, this.#maxScale())
        return {scale: to, x: at.x - (at.x - view.x) * to / view.scale, y: at.y - (at.y - view.y) * to / view.scale}
    }

    /** Shows a view, moving there from wherever the picture is when given how */
    #show(view: View, motion?: {duration: number, easing: string}) {
        const start = motion && !motionReduced() ? getComputedStyle(this.#image).transform : undefined
        for (const running of this.#image.getAnimations()) {running.cancel()}
        this.#view = view
        this.#image.style.transform = this.#transform(view)
        if (start) {this.#image.animate([{transform: start}, {transform: this.#image.style.transform}], motion)}
        this.#dialog.classList.toggle("vtd-lightbox-zoomed", view.scale > 1.001)
        this.#zoomOut.setAttribute("aria-disabled", String(view.scale <= 1.001))
        this.#zoomIn.setAttribute("aria-disabled", String(view.scale >= this.#maxScale() - 0.001))
    }

    /** The view as it is this moment, stopping any motion there */
    #settledView(): View {
        if (this.#image.getAnimations().length > 0) {
            const {a, e, f} = new DOMMatrix(getComputedStyle(this.#image).transform)
            this.#show({x: e, y: f, scale: a})
        }
        return this.#view
    }

    #zoomBy(factor: number) {
        if (this.#waiting) {return}
        const middle = {x: this.#stage.clientWidth / 2, y: this.#stage.clientHeight / 2}
        this.#show(this.#clamped(this.#zoomedTo(this.#view.scale * factor, middle)), {duration: MOTION_MS, easing: MOTION_EASE})
    }

    /** A click on the picture looks closer there, and another looks at all of it again; one beside it closes */
    #clicked(event: MouseEvent) {
        if (this.#controls.contains(event.target as Node) || this.#moved) {return}
        if (event.target !== this.#image) {
            this.close()
            return
        }
        if (this.#waiting || event.timeStamp - this.#clickedAt < DOUBLE_CLICK_MS) {return}
        this.#clickedAt = event.timeStamp
        const scale = this.#view.scale > 1.001 ? 1 : CLICK_ZOOM
        this.#show(this.#clamped(this.#zoomedTo(scale, {x: event.clientX, y: event.clientY})), {duration: MOTION_MS, easing: MOTION_EASE})
    }

    #key(event: KeyboardEvent) {
        if (event.ctrlKey || event.metaKey || event.altKey) {return}
        const pan: Record<string, Point> = {ArrowLeft: {x: 1, y: 0}, ArrowRight: {x: -1, y: 0}, ArrowUp: {x: 0, y: 1}, ArrowDown: {x: 0, y: -1}}
        if (event.key === "+" || event.key === "=") {
            this.#zoomBy(STEP_ZOOM)
        } else if (event.key === "-") {
            this.#zoomBy(1 / STEP_ZOOM)
        } else if (event.key === "0") {
            this.#zoomBy(1 / this.#view.scale)
        } else if (pan[event.key]) {
            const {x, y, scale} = this.#view
            this.#show(this.#clamped({x: x + pan[event.key].x * ARROW_STEP, y: y + pan[event.key].y * ARROW_STEP, scale}), {duration: MOTION_MS, easing: "ease-out"})
        } else {return}
        event.preventDefault()
    }

    /** A trackpad's pinch, or the wheel with ctrl or cmd, zooms; otherwise the wheel looks around */
    #wheel(event: WheelEvent) {
        event.preventDefault()
        if (this.#waiting) {return}
        const view = this.#settledView()
        // A wheel that counts in lines or pages, in px
        const unit = event.deltaMode === 0 ? 1 : event.deltaMode === 1 ? 16 : this.#stage.clientHeight
        if (event.ctrlKey || event.metaKey) {
            const by = Math.exp(-clamp(event.deltaY * unit, -50, 50) * 0.01)
            this.#show(this.#clamped(this.#zoomedTo(view.scale * by, {x: event.clientX, y: event.clientY})))
        } else {
            this.#show(this.#clamped({x: view.x - event.deltaX * unit, y: view.y - event.deltaY * unit, scale: view.scale}))
        }
    }

    #down(event: PointerEvent) {
        if (this.#waiting || event.button > 0) {return}
        if (this.#pointers.size === 0) {this.#moved = false}
        this.#pointers.set(event.pointerId, {x: event.clientX, y: event.clientY})
        this.#grip()
    }

    /** Starts the press or the pinch again from the fingers now down */
    #grip() {
        const view = this.#settledView()
        const [first, second] = [...this.#pointers.values()]
        this.#trail = []
        this.#press = first && !second ? {at: first, view} : undefined
        this.#pinch = first && second ? {...this.#between(first, second), view} : undefined
        if (this.#pinch) {this.#moved = true}
    }

    #between(a: Point, b: Point): {distance: number, middle: Point} {
        return {distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), middle: {x: (a.x + b.x) / 2, y: (a.y + b.y) / 2}}
    }

    #move(event: PointerEvent) {
        if (!this.#pointers.has(event.pointerId)) {return}
        // A mouse let go outside the window
        if (event.pointerType === "mouse" && (event.buttons & 1) === 0) {
            this.#up(event)
            return
        }
        this.#pointers.set(event.pointerId, {x: event.clientX, y: event.clientY})
        if (this.#pinch) {
            const [first, second] = [...this.#pointers.values()]
            const {distance, middle} = this.#between(first, second), {view} = this.#pinch
            const zoomed = this.#zoomedTo(view.scale * distance / this.#pinch.distance, this.#pinch.middle, view)
            this.#show({...zoomed, x: zoomed.x + middle.x - this.#pinch.middle.x, y: zoomed.y + middle.y - this.#pinch.middle.y})
            return
        }
        if (!this.#press) {return}
        const {at, view} = this.#press
        const dx = event.clientX - at.x, dy = event.clientY - at.y
        if (!this.#moved && Math.hypot(dx, dy) < DRAG_SLOP) {return}
        this.#moved = true
        this.#trail = [...this.#trail.filter(t => event.timeStamp - t.time < 100), {x: event.clientX, y: event.clientY, time: event.timeStamp}]
        if (view.scale > 1.001) {
            this.#dialog.classList.add("vtd-lightbox-dragging")
            this.#show(this.#clamped({x: view.x + dx, y: view.y + dy, scale: view.scale}))
        } else if (event.pointerType === "touch") {
            // Swiping a fitted picture away: it follows the finger, and the page shows through behind
            this.#show({...view, y: view.y + dy})
            this.#shade.style.opacity = String(1 - Math.min(0.6, Math.abs(dy) / 400))
        }
    }

    #up(event: PointerEvent) {
        if (!this.#pointers.delete(event.pointerId)) {return}
        if (this.#pinch) {
            this.#grip()
            if (this.#pointers.size < 2) {this.#pinch = undefined}
            this.#settle()
            return
        }
        const press = this.#press
        this.#press = undefined
        this.#dialog.classList.remove("vtd-lightbox-dragging")
        if (!press || !this.#moved) {return}
        const first = this.#trail[0], last = this.#trail.at(-1)
        const time = first && last ? last.time - first.time : 0
        // Held still before it was let go, it isn't thrown
        const thrown = time > 0 && event.timeStamp - last!.time < 50
        const speed = thrown ? {x: (last!.x - first.x) / time, y: (last!.y - first.y) / time} : {x: 0, y: 0}
        if (press.view.scale > 1.001) {
            const {x, y, scale} = this.#view
            if (Math.hypot(speed.x, speed.y) > 0.1) {
                this.#show(this.#clamped({x: x + speed.x * COAST_REACH, y: y + speed.y * COAST_REACH, scale}), {duration: COAST_MS, easing: COAST_EASE})
            }
            return
        }
        if (event.pointerType !== "touch") {return}
        if (event.type !== "pointercancel" && (Math.abs(this.#view.y - press.view.y) > DISMISS_DISTANCE || Math.abs(speed.y) > DISMISS_SPEED)) {
            this.close()
            return
        }
        this.#shade.style.opacity = ""
        this.#settle()
    }

    /** Springs back what a gesture took out of range */
    #settle() {
        this.#show(this.#clamped(this.#view), {duration: MOTION_MS, easing: "ease-out"})
        if (this.#pointers.size === 1) {this.#press = {at: [...this.#pointers.values()][0], view: this.#view}}
    }
}

let viewer: Viewer | undefined

/**
 * Shows a picture as large as the screen allows, over a dark backdrop, without leaving the page. It
 * grows from its thumbnail, when given one, and goes back there.
 *
 * A click on the picture looks closer at that spot, and another shows all of it again. The zoom
 * buttons, `+` and `-`, a pinch, or the wheel with ctrl or cmd go as close as wanted, a little at a
 * time. Zoomed in, a drag, the wheel, a swipe or the arrow keys look around. The close button,
 * `Escape`, a click beside the picture, or swiping it away on a touch screen closes it.
 *
 * For a page whose picture links are already in the document (server-rendered markup); otherwise
 * wrap the thumbnail in `<Lightbox/>`.
 */
export function openLightbox(options: LightboxOptionsType): void {
    viewer ??= new Viewer()
    viewer.open(options)
}

/**
 * Wraps its children - usually a smaller copy of the picture - in a link to the full picture that
 * opens it in the lightbox (`openLightbox`). The link stays a real link: with a modifier key or the
 * middle button, or before the script runs, it opens the picture as the browser would.
 */
export const Lightbox: FunctionComponent<LightboxAttrsType> = function(attrs: LightboxAttrsType, children: RenderableElements[]): HTMLAnchorElement {
    mountLightboxStyles()
    const link: HTMLAnchorElement = <a class="vtd-lightbox-trigger" href={attrs.src}>{children}</a>
    link.addEventListener("click", (event: MouseEvent) => {
        if (!isPlainClick(event)) {return}
        event.preventDefault()
        openLightbox({src: attrs.src, alt: attrs.alt, closeLabel: attrs.closeLabel, zoomInLabel: attrs.zoomInLabel, zoomOutLabel: attrs.zoomOutLabel,
            from: link.querySelector("img") ?? undefined})
    })
    return passthroughAttrsToElement<HTMLAnchorElement>(link, attrs)
}
