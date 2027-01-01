/// <reference lib="deno.ns" />

import { afterAll, beforeAll, describe, it } from "@std/testing/bdd"
import { assert, fail, assertEquals } from "@std/assert"

import type {Server} from "@velotype/veloserver"

import { launch } from "@astral/astral"
import type { Browser, ElementHandle, Page } from "@astral/astral"
import { closeAppServer, setOfModules, startAppServer } from "./base_server.ts"
import type { ServerContextMetadata } from "./base_server.ts"

const server_port = 3000
const baseUrl = `http://localhost:${server_port}`

describe('basic component rendering', () => {
    let server: Server<ServerContextMetadata>
    let browser: Browser
    let page: Page
    let pageErrors: string[] = []

    /**
     * Closes the browser if the run is cut short, so an interrupted run does not orphan a headless
     * Chrome to init.
     *
     * ⚠️ Not `Deno.addSignalListener`: a registered signal listener holds Deno's event loop open, so
     * the process would finish its tests and then never exit. `unload` keeps nothing alive. It does
     * not cover `kill -9`, which is the smaller problem.
     */
    globalThis.addEventListener("unload", () => {
        try {
            browser?.close()
        } catch {
            // Already gone, which is the outcome we wanted anyway
        }
    })

    beforeAll(async () => {
        server = await startAppServer(server_port)
        browser = await launch({
            headless: true,
            // --no-sandbox is needed in CI containers. The rest keep the browser's own footprint
            // down: this suite drives one small page at a 400x200 viewport and needs none of the
            // GPU, extension or background machinery a real browsing session does.
            args: [
                '--no-sandbox',
                '--disable-gpu',
                '--disable-extensions',
                '--disable-background-networking',
                '--disable-dev-shm-usage',
                '--renderer-process-limit=1',
            ]
        })
        page = await browser.newPage()
        // What the page threw, printed when a test fails: a module that throws while rendering
        // otherwise shows only as a selector that never appears
        page.addEventListener("pageerror", e => pageErrors.push(String(e.detail)))
        await page.setViewportSize({ width: 400, height: 200 })
    })
    afterAll(async () => {
        await page?.close()
        await browser?.close()
        if (server) { await closeAppServer(server, 'End basic tests') }
    })

    /**
     * Polls an in-page expression until it is truthy.
     *
     * `page.evaluate` with a *string* does not await a promise the expression returns, so anything
     * that takes time in the page (an animation, a sampling loop) has to store its result and be
     * polled for rather than awaited directly - two tests here hung for a full minute before this.
     */
    const waitUntil = async (probe: () => Promise<unknown>, description: string, timeoutMs = 5000) => {
        const start = Date.now()
        while (Date.now() - start < timeoutMs) {
            if (await probe()) {
                return
            }
            await new Promise(resolve => setTimeout(resolve, 50))
        }
        fail(`ERROR: timed out after ${timeoutMs}ms waiting for ${description}`)
    }

    /**
     * Which gallery modules to test, from `VTD_MODULES`. Unset means all of them.
     *
     * Set by `deno task test:only` and `deno task test:changed`, so that iterating on one component
     * does not pay for the other seventy. Every test names the module it drives, which is what
     * makes this possible without a second list to keep in step - a test cannot be filtered into
     * the wrong bucket, because the bucket is the argument it already had.
     */
    const selectedModules = (() => {
        const raw = Deno.env.get("VTD_MODULES")
        if (!raw) {
            return undefined
        }
        return new Set(raw.split(",").map(name => name.trim()).filter(name => name.length > 0))
    })()

    it({name: "no gallery page turns a string into DOM, under a policy that would refuse it", fn: async () => {
        // The control: a sweep that finds nothing means nothing unless the policy is really on
        await page.goto(`${baseUrl}/${setOfModules[0]}`, {waitUntil: 'load'})
        const refused = await page.evaluate(() => {
            try {
                document.createElement("div").innerHTML = "<b>x</b>"
                return false
            } catch {
                return true
            }
        })
        assertEquals(refused, true)

        const found: Record<string, string[]> = {}
        for (const module of setOfModules) {
            if (selectedModules !== undefined && !selectedModules.has(module)) {
                continue
            }
            await page.goto(`${baseUrl}/${module}`, {waitUntil: 'load'})
            const violations = await page.evaluate(() => (globalThis as unknown as {cspViolations: string[]}).cspViolations)
            if (violations.length > 0) {
                found[module] = violations
            }
        }
        assertEquals(found, {})
    }})

    const itWrap = (name: string, module: string, selector: string, testFn: (selection: ElementHandle) => void | Promise<void>) => {
        it({name,
            // `ignore`, not "don't register": a skipped test is still reported, so a subset run says
            // plainly what it did not cover rather than looking like a full green run
            ignore: selectedModules !== undefined && !selectedModules.has(module),
            fn: async () => {
                pageErrors = []
                try {
                    // `load`, not `networkidle2`. networkidle2 waits out a fixed idle window after
                    // the last request - measured at ~550ms per navigation against load's ~60ms,
                    // and every one of these tests navigates, so it was about 35s of the suite's
                    // runtime spent waiting for a network that had already gone quiet. The
                    // readiness that actually matters is the selector below, which is waited for
                    // either way: `load` already means the module script has run.
                    await page.goto(`${baseUrl}/${module}`, {waitUntil: 'load'})
                    const selection = await page.waitForSelector(selector)
                    if (selection) {
                        await testFn(selection)
                        // Nothing the test took out may stay held (leaks.ts) - unless the test left the
                        // module's page, as one following a link does
                        const leaks = await page.evaluate(`location.pathname === "/${module}" ? globalThis.__leaks() : null`)
                        if (leaks !== null) {
                            assertEquals(leaks, {mountedOffPage: [], neverPlaced: [], heldOffPage: 0}, `${module}: velotype holds what the page no longer shows`)
                        }
                    } else {
                        fail(`ERROR: Selector not found`)
                    }
                } catch (e) {
                    console.log("Exception",e)
                    if (pageErrors.length > 0) {console.log("The page threw:", pageErrors)}
                    fail("ERROR: Thrown exception")
                }
            }
        })
    }

    type TestVariation = {
        selector: string
        text?: string
        html?: string
        attributes?: {
            name: string
            value: string
        }[]
    }
    const testVariations = async (setOfVariations: TestVariation[]) => {
        for (const variant of setOfVariations) {
            console.log("testing variant:", variant)
            const selection = await page.waitForSelector(variant.selector)
            if (selection) {
                if (variant.text) {
                    assertEquals(await selection.innerText(),variant.text)
                }
                if (variant.html) {
                    assertEquals(await selection.innerHTML(),variant.html)
                }
                if (variant.attributes) {
                    for (const attribute of variant.attributes) {
                        assertEquals(await selection.getAttribute(attribute.name),attribute.value)
                    }
                }
            } else {
                fail(`ERROR: Selector not found: #${variant}`)
            }
        }
    }

    itWrap("an icon in layers draws each path over the last, with its own line width", "icon", "#layered-icon", async (_selection: ElementHandle) => {
        const paths = await page.evaluate(() => Array.from(document.querySelectorAll("#showcase-theme-light #layered-icon path")).map(p => ({
            d: p.getAttribute("d"),
            fill: p.getAttribute("fill"),
            stroke: p.getAttribute("stroke"),
            width: p.getAttribute("stroke-width"),
            cap: p.getAttribute("stroke-linecap"),
        })))
        if (paths.length != 2) {fail(`ERROR: expected the lens and its glint as two paths, got ${paths.length}`)}
        assertEquals(paths[0].width, "2")
        assertEquals(paths[1].width, "1.2")
        assertEquals(paths[1].d, "M7.6 9.4a3.2 3.2 0 0 1 1.9-1.9")
        for (const path of paths) {
            if (path.fill != "none" || path.stroke != "currentcolor" || path.cap != "round") {
                fail(`ERROR: expected each layer drawn as round-ended lines in the text colour, got ${JSON.stringify(path)}`)
            }
        }
        // An icon without layers stays one path
        const tickPaths = await page.evaluate(() => document.querySelectorAll("#showcase-theme-light #labelled-glyph path").length)
        assertEquals(tickPaths, 1)
    })

    itWrap("render default button", "button", "#default-button", async (selection: ElementHandle) => {
        assertEquals(await selection.innerText(),"default button")
    })

    // Browsers make localStorage *throw* when storage is blocked - Safari in third-party iframes,
    // strict tracking protection, opaque origins. Theme.injectStyles() reads it first thing, so an
    // unguarded read stopped every consumer from mounting there. This blocks storage before any
    // page script runs, the way such a browser does, and checks the page still renders and themes.
    // A FormField's label has to name its control for assistive technology - a label that only
    // sits beside it is read as stray text, and the control as unnamed. Each label must point at
    // the control inside its own field, and the ids it hands out must be unique on the page (the
    // form page renders its gallery twice, once per theme).
    it({name: "form field labels name their controls",
        ignore: selectedModules !== undefined && !selectedModules.has("form"),
        fn: async () => {
            await page.goto(`${baseUrl}/form`, {waitUntil: "networkidle0"})
            const state = await page.evaluate(() => {
                const labels = [...document.querySelectorAll<HTMLLabelElement>(".vtd-form-field-label")]
                // The labelled controls' ids - the page's own fixtures repeat ids per theme.
                const ids = labels.map(l => l.htmlFor).filter(id => id !== "")
                return {
                    labels: labels.length,
                    linked: labels.filter(l => {
                        const target = l.htmlFor ? document.getElementById(l.htmlFor) : null
                        return target !== null && l.closest(".vtd-form-field")!.contains(target) && /^(INPUT|SELECT|TEXTAREA)$/.test(target.tagName)
                    }).length,
                    duplicateIds: ids.length - new Set(ids).size
                }
            })
            if (state.labels === 0) {fail("ERROR: the form page rendered no field labels")}
            assertEquals(state.linked, state.labels, `every label should name its own control, ${state.linked} of ${state.labels} do`)
            assertEquals(state.duplicateIds, 0, "generated ids must be unique")
        }
    })

    itWrap("a button doing work ignores clicks until it's done, and for at least its minimum busy time", "button", "#work-button", async (_selection: ElementHandle) => {
        // Three quick clicks on work that finishes at once: one piece of work
        await page.evaluate(() => { const b = document.querySelector<HTMLButtonElement>("#work-button")!; b.click(); b.click(); b.click() })
        // Read as textContent: while busy the label sits hidden under the spinner
        assertEquals(await page.evaluate(() => document.querySelector("#work-button")!.textContent), "work done 1 times")
        assertEquals(await page.evaluate(() => document.querySelector("#work-button")!.getAttribute("aria-busy")), "true")
        // After the minimum busy time it takes clicks again
        await new Promise(r => setTimeout(r, 650))
        assertEquals(await page.evaluate(() => document.querySelector("#work-button")!.getAttribute("aria-busy")), null)
        await page.evaluate(() => document.querySelector<HTMLButtonElement>("#work-button")!.click())
        assertEquals(await page.evaluate(() => document.querySelector("#work-button")!.textContent), "work done 2 times")
        // An async handler that throws before done() still frees its button once it settles
        await page.evaluate(() => { globalThis.addEventListener("unhandledrejection", e => e.preventDefault()); document.querySelector<HTMLButtonElement>("#failing-work-button")!.click() })
        await new Promise(r => setTimeout(r, 650))
        assertEquals(await page.evaluate(() => document.querySelector("#failing-work-button")!.getAttribute("aria-busy")), null)
        // loadingOnClick={false} opts out: every click counts
        await page.evaluate(() => { const b = document.querySelector<HTMLButtonElement>("#unguarded-work-button")!; b.click(); b.click(); b.click() })
        assertEquals(await page.evaluate(() => document.querySelector("#unguarded-work-button")!.textContent), "unguarded work done 3 times")
    })

    itWrap("a button with an address is a link: a plain click routes in the page, a new-tab click is the browser's", "button", "#spa-link-button", async (_selection: ElementHandle) => {
        const r = await page.evaluate(() => {
            const link = document.querySelector("#spa-link-button") as HTMLAnchorElement
            const disabled = [...document.querySelectorAll<HTMLAnchorElement>("#showcase-theme-light a.vtd-button")].find(a => a.textContent?.includes("(disabled)"))!
            // What the component did to each click, read after it has had its say; the browser
            // is then stopped from opening a tab or loading the page
            const prevented: boolean[] = []
            const watch = (e: Event) => { prevented.push(e.defaultPrevented); e.preventDefault() }
            document.addEventListener("click", watch)
            const start = location.pathname + location.search
            link.dispatchEvent(new MouseEvent("click", {bubbles: true, cancelable: true, metaKey: true}))
            link.dispatchEvent(new MouseEvent("click", {bubbles: true, cancelable: true, ctrlKey: true}))
            link.dispatchEvent(new MouseEvent("click", {bubbles: true, cancelable: true, button: 1}))
            const afterModified = location.pathname + location.search
            link.dispatchEvent(new MouseEvent("click", {bubbles: true, cancelable: true}))
            const afterPlain = location.pathname + location.search
            document.removeEventListener("click", watch)
            history.replaceState(null, "", start)
            return {
                tag: link.tagName, href: link.getAttribute("href"), prevented,
                moved: [afterModified === start, afterPlain],
                disabled: {href: disabled.getAttribute("href"), ariaDisabled: disabled.getAttribute("aria-disabled")}
            }
        })
        assertEquals(r, {
            tag: "A", href: "/button?went=1", prevented: [false, false, false, true],
            moved: [true, "/button?went=1"],
            disabled: {href: null, ariaDisabled: "true"}
        })
    })

    it({name: "components still mount when storage access throws",
        ignore: selectedModules !== undefined && !selectedModules.has("button"),
        fn: async () => {
            const bindings = page.unsafelyGetCelestialBindings()
            const {identifier} = await bindings.Page.addScriptToEvaluateOnNewDocument({source: `
                Object.defineProperty(window, "localStorage", {configurable: true, get() {
                    throw new DOMException("The operation is insecure.", "SecurityError")
                }})`})
            try {
                await page.goto(`${baseUrl}/button`, {waitUntil: "load"})
                const button = await page.waitForSelector("#default-button")
                assertEquals(await button.innerText(), "default button")
                const state = await page.evaluate(() => {
                    let blocked = false
                    try { void localStorage } catch { blocked = true }
                    return {blocked, theme: document.documentElement.getAttribute("data-theme")}
                })
                // Proves the block was really in force, not that the test passed by accident.
                assertEquals(state.blocked, true)
                // Falls back to the browser's preference rather than leaving the page unthemed.
                assert(state.theme === "light" || state.theme === "dark", `expected a theme, got ${state.theme}`)
            } finally {
                // One tab serves the whole suite; leaving storage blocked would break every test after this.
                await bindings.Page.removeScriptToEvaluateOnNewDocument({identifier})
            }
        }
    })

    itWrap("set of time-ago tests", "time-ago", "#timeago-page", async (_pageLoadSelection: ElementHandle) => {
        const setOfVariations = [
            {selector: "#now", text: "now"},
            {selector: "#less-1", text: "now"},
            {selector: "#less-10", text: "now"},
            {selector: "#less-30", text: "now"},
            {selector: "#less-62", text: "1 minute ago"},
            {selector: "#less-160", text: "2 minutes ago"},
            {selector: "#less-4000", text: "1 hour ago"},
            {selector: "#less-40000", text: "11 hours ago"},
            {selector: "#less-100000", text: "1 day ago"},
            {selector: "#less-400000", text: "4 days ago"},
            {selector: "#less-4000000", text: "46 days ago"},
        ]
        await testVariations(setOfVariations)
    })

    itWrap("checkbox click toggles change count", "checkbox", "#clickable-checkbox", async (selection: ElementHandle) => {
        assertEquals(await selection.innerText(), "clickable checkbox (changed 0 times)")
        await selection.click()
        assertEquals(await selection.innerText(), "clickable checkbox (changed 1 times)")
    })

    itWrap("choice cards pick one, report it, change no DOM, and keep a disabled card out", "choice-cards", "#light-choice", async (_selection: ElementHandle) => {
        const result = await page.evaluate(() => {
            const root = document.querySelector("#light-choice") as HTMLElement
            const cards = [...root.querySelectorAll(".vtd-choice-cards-card")] as HTMLElement[]
            const observer = new MutationObserver(() => {})
            observer.observe(root, {childList: true, subtree: true, attributes: true, characterData: true})
            // Three rounds there and back: picking only moves checked, which the CSS reads
            for (let i = 0; i < 3; i++) {cards[1].click(); cards[0].click()}
            cards[1].click()
            const records = observer.takeRecords().filter(r => r.type === "childList").length
            const inputs = [...root.querySelectorAll("input")] as HTMLInputElement[]
            const disabledRoot = document.querySelector("#light-disabled") as HTMLElement
            const disabledCards = [...disabledRoot.querySelectorAll(".vtd-choice-cards-card")] as HTMLElement[]
            disabledCards[1].click()
            const disabledInputs = [...disabledRoot.querySelectorAll("input")] as HTMLInputElement[]
            return {
                checked: inputs.map(i => i.checked),
                picked: document.querySelector(".light-picked")?.textContent,
                records,
                legend: root.querySelector("legend")?.textContent,
                disabledChecked: disabledInputs.map(i => i.checked),
                hint: !!disabledRoot.querySelector(".vtd-tooltip-when-disabled .vtd-tooltip")
            }
        })
        assertEquals(result.checked, [false, true])
        assertEquals(result.picked, "anyone")
        assertEquals(result.records, 0)
        assertEquals(result.legend, "Who can reply?")
        assertEquals(result.disabledChecked, [true, false])
        assertEquals(result.hint, true)
    })

    itWrap("choice cards set a caption on a tray, or keep it for screen readers only", "choice-cards", "#light-tray", async (_selection: ElementHandle) => {
        const result = await page.evaluate(() => {
            const tray = document.querySelector("#light-tray") as HTMLElement
            const hidden = document.querySelector("#light-hidden") as HTMLElement
            const trayLegend = tray.querySelector("legend") as HTMLElement
            const hiddenLegend = hidden.querySelector("legend") as HTMLElement
            const firstCard = tray.querySelector(".vtd-choice-cards-card") as HTMLElement
            return {
                trayed: tray.classList.contains("vtd-choice-cards-tray"),
                trayBackground: getComputedStyle(tray).backgroundColor,
                legendInside: trayLegend.getBoundingClientRect().top > tray.getBoundingClientRect().top
                    && trayLegend.getBoundingClientRect().bottom <= firstCard.getBoundingClientRect().top,
                hiddenText: hiddenLegend.textContent,
                hiddenWidth: hiddenLegend.getBoundingClientRect().width,
                hiddenTrayed: hidden.classList.contains("vtd-choice-cards-tray"),
            }
        })
        assertEquals(result.trayed, true)
        assertEquals(result.trayBackground === "rgba(0, 0, 0, 0)", false)
        assertEquals(result.legendInside, true)
        assertEquals(result.hiddenText, "How can guests reply?")
        assertEquals(result.hiddenWidth <= 1, true)
        assertEquals(result.hiddenTrayed, false)
    })

    itWrap("toggle click toggles change count", "toggle", "#clickable-toggle", async (selection: ElementHandle) => {
        assertEquals(await selection.innerText(), "clickable toggle (changed 0 times)")
        await selection.click()
        assertEquals(await selection.innerText(), "clickable toggle (changed 1 times)")
    })

    itWrap("tabs switches panel on click", "tabs", "#default-tabs", async (_pageLoadSelection: ElementHandle) => {
        const panel = await page.waitForSelector("#default-tabs .vtd-tabs-panel-active")
        if (!panel) {fail("ERROR: tab panel not found")}
        assertEquals(await panel.innerText(), "High-level summary content goes here.")

        const secondTabButton = await page.$("#default-tabs .vtd-tabs-tab:nth-child(2)")
        if (!secondTabButton) {fail("ERROR: second tab button not found")}
        await secondTabButton.click()

        // Re-query rather than reusing `panel` - switching tabs doesn't tear down and rebuild
        // any panel anymore (that's the whole point), but the *previously active* panel is now
        // the inactive one, so the active-panel selector needs to be re-evaluated regardless.
        const updatedPanel = await page.waitForSelector("#default-tabs .vtd-tabs-panel-active")
        if (!updatedPanel) {fail("ERROR: updated tab panel not found")}
        const hasTeamInput = await page.evaluate(() => !!document.querySelector("#default-tabs .vtd-tabs-panel-active #team-tab-input"))
        if (!hasTeamInput) {fail("ERROR: expected the visible panel to be the Team Members tab (containing #team-tab-input)")}
    })

    itWrap("tabs report a change of tab, and only a change", "tabs", "#reporting-tabs", async (_selection: ElementHandle) => {
        const changes = await page.evaluate(`(() => {
            const scope = document.querySelector('#showcase-theme-light #reporting-tabs')
            const tabs = scope.querySelectorAll('.vtd-tabs-tab')
            tabs[1].click()                 // B was already active: no change
            tabs[0].click()                 // A
            tabs[0].dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowRight', bubbles: true}))  // B
            tabs[1].dispatchEvent(new KeyboardEvent('keydown', {key: 'End', bubbles: true}))         // C
            return globalThis.__tabChanges
        })()`)
        assertEquals(changes, ["a", "b", "c"])
    })

    itWrap("a tab strip never scrolls up and down, so a wheel over it scrolls the page", "tabs", "#default-tabs", async (_selection: ElementHandle) => {
        // A strip that scrolls sideways is a scroll container on both axes, so a tab reaching past
        // its bottom edge makes it scroll up and down too, and a wheel over the tabs stops there
        const r = await page.evaluate(() => [...document.querySelectorAll(".vtd-tabs-list")].map(l => {
            const active = l.querySelector(".vtd-tabs-tab-active") as HTMLElement
            return {
                overflow: l.scrollHeight - l.clientHeight,
                // The active tab's underline still covers the strip's baseline
                underlineToEdge: Math.round(l.getBoundingClientRect().bottom - active.getBoundingClientRect().bottom)
            }
        }))
        for (const each of r) {
            if (each.overflow > 0 || each.underlineToEdge !== 0) {fail(`ERROR: a tab strip scrolls up and down or its underline moved: ${JSON.stringify(r)}`)}
        }
    })

    itWrap("tabs label text position doesn't shift when a tab becomes active", "tabs", "#default-tabs", async (_pageLoadSelection: ElementHandle) => {
        const firstTabLeftBefore = await page.evaluate(() => document.querySelector("#default-tabs .vtd-tabs-tab:nth-child(1)")!.getBoundingClientRect().left)

        const secondTabButton = await page.$("#default-tabs .vtd-tabs-tab:nth-child(2)")
        if (!secondTabButton) {fail("ERROR: second tab button not found")}
        await secondTabButton.click()
        await page.waitForSelector("#default-tabs .vtd-tabs-panel-active")

        const firstTabLeftAfter = await page.evaluate(() => document.querySelector("#default-tabs .vtd-tabs-tab:nth-child(1)")!.getBoundingClientRect().left)
        const secondTabLeftAfter = await page.evaluate(() => document.querySelector("#default-tabs .vtd-tabs-tab:nth-child(2)")!.getBoundingClientRect().left)
        if (firstTabLeftBefore != firstTabLeftAfter) {fail(`ERROR: expected the first tab's position to stay put when a later tab becomes active, was ${firstTabLeftBefore} -> ${firstTabLeftAfter}`)}

        // Re-select the first tab and confirm the second tab (now inactive again) also lands back where it started
        const firstTabButton = await page.$("#default-tabs .vtd-tabs-tab:nth-child(1)")
        if (!firstTabButton) {fail("ERROR: first tab button not found")}
        await firstTabButton.click()
        await page.waitForSelector("#default-tabs .vtd-tabs-panel-active")
        const secondTabLeftInactive = await page.evaluate(() => document.querySelector("#default-tabs .vtd-tabs-tab:nth-child(2)")!.getBoundingClientRect().left)
        if (secondTabLeftAfter != secondTabLeftInactive) {fail(`ERROR: expected the second tab's position to be the same whether active or not, was ${secondTabLeftAfter} (active) vs ${secondTabLeftInactive} (inactive)`)}
    })

    itWrap("tabs keep an inactive panel's content (and its state) mounted instead of rebuilding it", "tabs", "#default-tabs", async (_selection: ElementHandle) => {
        // Switch to the "Team Members" tab (which holds a real TextBox) and type into it.
        await page.evaluate(() => (document.querySelector("#default-tabs .vtd-tabs-tab:nth-child(2)") as HTMLElement)?.click())
        await page.evaluate(() => {
            const input = document.querySelector("#team-tab-input") as HTMLInputElement
            input.value = "typed value"
            input.dispatchEvent(new Event("input", {bubbles: true}))
        })

        // Switch away to another tab and back.
        await page.evaluate(() => (document.querySelector("#default-tabs .vtd-tabs-tab:nth-child(1)") as HTMLElement)?.click())
        const stillMountedButInactive = await page.evaluate(() => {
            const panel = document.getElementById("team-tab-input")?.closest(".vtd-tabs-panel")
            return !!panel && !panel.classList.contains("vtd-tabs-panel-active")
        })
        if (!stillMountedButInactive) {fail("ERROR: expected the inactive panel to still be mounted (just not active), not removed")}
        await page.evaluate(() => (document.querySelector("#default-tabs .vtd-tabs-tab:nth-child(2)") as HTMLElement)?.click())

        const valueAfterSwitchingBack = await page.evaluate(() => (document.getElementById("team-tab-input") as HTMLInputElement)?.value)
        if (valueAfterSwitchingBack != "typed value") {fail(`ERROR: expected the typed value to survive switching tabs away and back, got: ${valueAfterSwitchingBack}`)}
    })

    itWrap("nav-link highlights the active route and updates on navigation", "nav-link", "#navlink-home", async (selection: ElementHandle) => {
        const initialClass = await selection.getAttribute("class")
        if (!initialClass?.includes("vtd-nav-link-active")) {
            fail(`ERROR: expected home NavLink to start active, class was: ${initialClass}`)
        }

        const otherLink = await page.$("a[href='/nav-link/other']")
        if (!otherLink) {fail("ERROR: other nav-link not found")}
        await otherLink.click()

        const updatedHome = await page.waitForSelector("#navlink-home")
        if (!updatedHome) {fail("ERROR: home nav-link not found after navigation")}
        const updatedClass = await updatedHome.getAttribute("class")
        if (updatedClass?.includes("vtd-nav-link-active")) {
            fail(`ERROR: expected home NavLink to no longer be active, class was: ${updatedClass}`)
        }

        const updatedOtherLink = await page.$("a[href='/nav-link/other']")
        if (!updatedOtherLink) {fail("ERROR: other nav-link not found after navigation")}
        const otherClass = await updatedOtherLink.getAttribute("class")
        if (!otherClass?.includes("vtd-nav-link-active")) {
            fail(`ERROR: expected other NavLink to become active, class was: ${otherClass}`)
        }
    })

    itWrap("pagination clicking a page number updates current page", "pagination", "#pagination-current-3", async (selection: ElementHandle) => {
        assertEquals(await selection.innerText(), "Current page: 1")

        const pageThreeButton = await page.$("#default-pagination .vtd-pagination button:nth-child(4)")
        if (!pageThreeButton) {fail("ERROR: page 3 button not found")}
        assertEquals(await pageThreeButton.innerText(), "3")
        await pageThreeButton.click()

        const updated = await page.waitForSelector("#pagination-current-3")
        if (!updated) {fail("ERROR: current-page display not found after click")}
        assertEquals(await updated.innerText(), "Current page: 3")
    })

    itWrap("pagination doesn't duplicate a page number when totalPages is small", "pagination", "#two-pages-pagination", async (_selection: ElementHandle) => {
        // Previous and next are drawn glyphs (CommonThemeOptions.prevSymbol/nextSymbol), so they read as "glyph"
        const twoPageLabels = await page.evaluate(() => Array.from(document.getElementById("two-pages-pagination")!.querySelectorAll(".vtd-pagination button")).map(b => b.textContent || (b.querySelector(".vtd-icon") ? "glyph" : "")))
        if (JSON.stringify(twoPageLabels) != JSON.stringify(["glyph", "1", "2", "glyph"])) {fail(`ERROR: expected exactly one "2" button with totalPages=2, got: ${JSON.stringify(twoPageLabels)}`)}

        const onePageLabels = await page.evaluate(() => Array.from(document.getElementById("one-page-pagination")!.querySelectorAll(".vtd-pagination button")).map(b => b.textContent || (b.querySelector(".vtd-icon") ? "glyph" : "")))
        if (JSON.stringify(onePageLabels) != JSON.stringify(["glyph", "1", "glyph"])) {fail(`ERROR: expected no page-2 button at all with totalPages=1, got: ${JSON.stringify(onePageLabels)}`)}
    })

    itWrap("menu opens on trigger click and closes after picking an item", "menu", "#actions-menu", async (selection: ElementHandle) => {
        const initialOpen = await selection.getAttribute("open")
        if (initialOpen !== null) {fail(`ERROR: expected menu to start closed, open was: ${initialOpen}`)}

        const summary = await page.$("#actions-menu summary")
        if (!summary) {fail("ERROR: summary not found")}
        await summary.click()

        const openedMenu = await page.waitForSelector("#actions-menu[open]")
        if (!openedMenu) {fail("ERROR: menu did not open after clicking trigger")}

        const firstItem = await page.$("#actions-menu .vtd-menu-item")
        if (!firstItem) {fail("ERROR: menu item not found")}
        await firstItem.click()

        const closedMenu = await page.waitForSelector("#actions-menu")
        if (!closedMenu) {fail("ERROR: menu not found after clicking item")}
        const openAfterClick = await closedMenu.getAttribute("open")
        if (openAfterClick !== null) {fail(`ERROR: expected menu to close after picking an item, open was: ${openAfterClick}`)}

        const clickCount = await page.waitForSelector("#menu-click-count")
        if (!clickCount) {fail("ERROR: click count element not found")}
        assertEquals(await clickCount.innerText(), "clicked 1 times")
    })

    itWrap("menu closes when clicking outside of it", "menu", "#actions-menu", async (_selection: ElementHandle) => {
        const summary = await page.$("#actions-menu summary")
        if (!summary) {fail("ERROR: summary not found")}
        await summary.click()

        const openedMenu = await page.waitForSelector("#actions-menu[open]")
        if (!openedMenu) {fail("ERROR: menu did not open after clicking trigger")}

        const outsideElement = await page.$("#menu-click-count")
        if (!outsideElement) {fail("ERROR: outside element not found")}
        await outsideElement.click()

        const closedMenu = await page.waitForSelector("#actions-menu")
        if (!closedMenu) {fail("ERROR: menu not found after outside click")}
        const openAfterOutsideClick = await closedMenu.getAttribute("open")
        if (openAfterOutsideClick !== null) {
            fail(`ERROR: expected menu to close after an outside click, open was: ${openAfterOutsideClick}`)
        }
    })

    itWrap("menu with closeOnOutsideClick={false} stays open on an outside click", "menu", "#stays-open-menu", async (_selection: ElementHandle) => {
        const summary = await page.$("#stays-open-menu summary")
        if (!summary) {fail("ERROR: summary not found")}
        await summary.click()

        const openedMenu = await page.waitForSelector("#stays-open-menu[open]")
        if (!openedMenu) {fail("ERROR: menu did not open after clicking trigger")}

        await page.evaluate(() => { document.body.click() })

        const stillOpen = await page.$("#stays-open-menu[open]")
        if (!stillOpen) {fail("ERROR: expected menu with closeOnOutsideClick={false} to stay open after an outside click")}
    })

    itWrap("toast appears on trigger click and auto-dismisses after its duration", "toast", "#toast-quick-btn", async (selection: ElementHandle) => {
        await selection.click()

        const toast = await page.waitForSelector(".vtd-toast")
        if (!toast) {fail("ERROR: toast did not appear after clicking trigger")}
        // The message, then the dismiss button's drawn cross (CommonThemeOptions.closeSymbol)
        assertEquals((await toast.innerText()).trim(), "Gone in a flash")
        assert(await page.$(".vtd-toast .vtd-toast-dismiss .vtd-icon"), "ERROR: the toast's dismiss button shows no cross")

        // Its 500ms, then the 300ms it takes to fade out
        await new Promise(resolve => setTimeout(resolve, 1100))
        const stillThere = await page.$(".vtd-toast")
        if (stillThere) {fail("ERROR: expected toast to have auto-dismissed after its duration elapsed")}
    })

    itWrap("a toast shown over a modal is above its backdrop, and stays when the modal closes", "toast", "#toast-modal", async (_selection: ElementHandle) => {
        for (let round = 0; round < 3; round++) {
            const result = await page.evaluate(async () => {
                const dialog = document.querySelector("#toast-modal dialog") as HTMLDialogElement
                dialog.showModal()
                ;(dialog.querySelector("#toast-in-modal-btn") as HTMLElement).click()
                const toasts = document.querySelectorAll(".vtd-toast")
                const toast = toasts[toasts.length - 1] as HTMLElement
                const box = toast.getBoundingClientRect()
                const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
                const insideModal = toast.closest("dialog") === dialog
                const onTop = !!hit && toast.contains(hit)
                // The dialog's close event, which moves the toasts back, comes a task later; this
                // listener was added after the toast's own, so it runs after it
                const closed = new Promise(resolve => dialog.addEventListener("close", resolve, {once: true}))
                dialog.close()
                await closed
                const backOnBody = toast.isConnected && toast.closest("dialog") === null
                toast.remove()
                return {insideModal, onTop, backOnBody}
            })
            if (!result.insideModal) {fail("ERROR: expected the toast to be placed inside the open modal")}
            if (!result.onTop) {fail("ERROR: expected the toast to be the topmost element at its own position, above the modal's backdrop")}
            if (!result.backOnBody) {fail("ERROR: expected the toast to stay, back on the page, once the modal closed")}
        }
    })

    itWrap("accordion exclusive group closes the other section when one is opened", "accordion", "#exclusive-accordion", async (_selection: ElementHandle) => {
        // Everything here runs through page.evaluate() rather than holding onto
        // ElementHandles across the clicks: querying/clicking via ElementHandle intermittently
        // throws here ("unable to get stable box model" / a destroyed remote object) later in
        // this suite's run, even though the same element is clickable via ElementHandle in
        // isolation - a plain in-page evaluate sidesteps whatever that Astral/Deno-test
        // interaction is, since it never keeps a handle alive across a click.
        const readOpenStates = () => page.evaluate(() => {
            const details = document.querySelectorAll("#exclusive-accordion details")
            return {first: (details[0] as HTMLDetailsElement | undefined)?.open, second: (details[1] as HTMLDetailsElement | undefined)?.open}
        })
        const clickSummary = (index: number) => page.evaluate((i: number) => {
            const summaries = document.querySelectorAll("#exclusive-accordion summary")
            ;(summaries[i] as HTMLElement | undefined)?.click()
        }, {args: [index]})

        const beforeClicks = await readOpenStates()
        if (beforeClicks.first) {fail("ERROR: expected first section to start closed")}

        await clickSummary(0)
        const afterFirstClick = await readOpenStates()
        if (!afterFirstClick.first) {fail("ERROR: expected first section to open after clicking its summary")}

        await clickSummary(1)
        const afterSecondClick = await readOpenStates()
        if (!afterSecondClick.second) {fail("ERROR: expected second section to open after clicking its summary")}
        // The displaced section is animated closed, so `open` stays true until that finishes -
        // it is no longer removed synchronously with the click (see disclosure-view.tsx)
        await waitUntil(
            async () => !(await readOpenStates()).first,
            "the displaced section to finish closing")
        const afterClosing = await readOpenStates()
        if (afterClosing.first) {fail("ERROR: expected first section to close once a sibling in the exclusive group opened")}
    })

    itWrap("drawer opens on trigger click and closes on its close button", "drawer", "#open-drawer-btn", async (selection: ElementHandle) => {
        await selection.click()

        const openedDrawer = await page.waitForSelector(".vtd-drawer[open]")
        if (!openedDrawer) {fail("ERROR: drawer did not open after clicking trigger")}

        // It slides out first, still open, and closes when the slide ends
        const closing = await page.evaluate(async () => {
            const dialog = document.querySelector(".vtd-drawer") as HTMLDialogElement
            ;(dialog.querySelector("button") as HTMLElement).click()
            const during = {open: dialog.open, sliding: dialog.classList.contains("vtd-drawer-closing")}
            await new Promise(resolve => setTimeout(resolve, 500))
            return {during, after: {open: dialog.open, sliding: dialog.classList.contains("vtd-drawer-closing")}}
        })
        if (!closing.during.open || !closing.during.sliding) {fail(`ERROR: expected the drawer to slide out before closing: ${JSON.stringify(closing.during)}`)}
        if (closing.after.open || closing.after.sliding) {fail(`ERROR: expected drawer to close after clicking its close button: ${JSON.stringify(closing.after)}`)}
    })

    itWrap("drawer placement and enterFrom apply independently", "drawer", "#open-bottom-drawer-btn", async (selection: ElementHandle) => {
        await selection.click()
        await page.waitForSelector(".vtd-drawer[open]")

        const classInfo = await page.evaluate(() => {
            const dialog = Array.from(document.querySelectorAll(".vtd-drawer[open]"))[0] as HTMLDialogElement
            return {
                hasPosition: dialog.classList.contains("vtd-drawer-position-bottom"),
                hasEnter: dialog.classList.contains("vtd-drawer-enter-right"),
            }
        })
        if (!classInfo.hasPosition) {fail("ERROR: expected placement=\"bottom\" to apply the vtd-drawer-position-bottom class")}
        if (!classInfo.hasEnter) {fail("ERROR: expected enterFrom=\"right\" to apply the vtd-drawer-enter-right class, independent of placement")}
    })

    /** A little longer than the library's motion, for what waits for one to end */
    const afterMotion = () => new Promise(resolve => setTimeout(resolve, 400))

    itWrap("lightbox opens a thumbnail's picture on the page, and closes on a click beside it, the close button or Escape", "lightbox", "#default-lightbox", async (_selection: ElementHandle) => {
        const state = () => page.evaluate(() => {
            const dialog = document.querySelector("dialog.vtd-lightbox") as HTMLDialogElement | null
            return {open: !!dialog?.open, src: (dialog?.querySelector("img") as HTMLImageElement | null)?.getAttribute("src")?.slice(0, 18) ?? "", label: dialog?.querySelector(".vtd-lightbox-close")?.getAttribute("aria-label") ?? ""}
        })
        const open = () => page.evaluate(() => { (document.querySelector("#default-lightbox") as HTMLAnchorElement).click() })
        // The page stays where it is: the click opens the dialog instead of following the link
        const before = await page.evaluate(() => location.href)
        await open()
        assertEquals(await state(), {open: true, src: "data:image/svg+xml", label: "Close"})
        assertEquals(await page.evaluate(() => location.href), before)
        assertEquals(await page.evaluate(() => document.activeElement?.classList.contains("vtd-lightbox-close")), true)
        // A click on the picture itself leaves it open; one beside it closes it, once it's back at its thumbnail
        await page.evaluate(() => { (document.querySelector("dialog.vtd-lightbox img") as HTMLElement).click() })
        await afterMotion()
        assertEquals((await state()).open, true)
        await page.evaluate(() => { (document.querySelector("dialog.vtd-lightbox .vtd-lightbox-stage") as HTMLElement).click() })
        await afterMotion()
        assertEquals((await state()).open, false)
        // The close button, and again - one shared dialog, so a second and third opening work the same
        await open()
        await page.evaluate(() => { (document.querySelector("dialog.vtd-lightbox .vtd-lightbox-close") as HTMLElement).click() })
        await afterMotion()
        assertEquals((await state()).open, false)
        await open()
        await page.keyboard.press("Escape")
        await afterMotion()
        assertEquals((await state()).open, false)
        // Opened again while it's closing, it stays open
        await open()
        await page.evaluate(() => {
            (document.querySelector("dialog.vtd-lightbox .vtd-lightbox-close") as HTMLElement).click();
            (document.querySelector("#default-lightbox") as HTMLAnchorElement).click()
        })
        await afterMotion()
        assertEquals((await state()).open, true)
        await page.keyboard.press("Escape")
        await afterMotion()
        assertEquals(await page.evaluate(() => document.querySelectorAll("dialog.vtd-lightbox").length), 1)
    })

    itWrap("lightbox zooms a step at a time, looks around by dragging, and opens fitted again", "lightbox", "#default-lightbox", async (_selection: ElementHandle) => {
        // What the picture's own transform says: animations toward it don't run in this tab
        const state = () => page.evaluate(() => {
            const dialog = document.querySelector("dialog.vtd-lightbox") as HTMLDialogElement
            const [x, y, scale] = (dialog.querySelector("img") as HTMLElement).style.transform.match(/-?[\d.]+/g)!.map(Number)
            const off = (name: string) => dialog.querySelector(`.vtd-lightbox-zoom-${name}`)!.getAttribute("aria-disabled") === "true"
            return {x, y, scale: Math.round(scale * 100) / 100, outOff: off("out"), inOff: off("in")}
        })
        const press = (name: string) => page.evaluate((name: string) => { (document.querySelector(`dialog.vtd-lightbox .vtd-lightbox-${name}`) as HTMLElement).click() }, {args: [name]})
        await page.evaluate(() => { (document.querySelector("#default-lightbox") as HTMLAnchorElement).click() })
        const fitted = await state()
        assertEquals([fitted.scale, fitted.outOff, fitted.inOff], [1, true, false])
        // A click looks closer at the spot clicked, which stays under the pointer
        const spot = await page.evaluate(() => {
            const image = document.querySelector("dialog.vtd-lightbox img") as HTMLImageElement
            const stage = document.querySelector("dialog.vtd-lightbox .vtd-lightbox-stage") as HTMLElement
            const at = {x: stage.clientWidth / 2, y: stage.clientHeight / 2}
            image.dispatchEvent(new MouseEvent("click", {bubbles: true, clientX: at.x, clientY: at.y}))
            return at
        })
        const clicked = await state()
        assertEquals([clicked.scale, clicked.outOff], [2, false])
        assertEquals(Math.round((spot.y - clicked.y) / 2), Math.round(spot.y - fitted.y))
        // A press catches the picture wherever its motion has got to, and motions don't advance in this tab
        const arrive = () => page.evaluate(() => { for (const motion of document.querySelector("dialog.vtd-lightbox img")!.getAnimations()) {motion.finish()} })
        // A drag looks around, and the click that ends it doesn't zoom back out
        await arrive()
        await page.evaluate(() => {
            const image = document.querySelector("dialog.vtd-lightbox img") as HTMLImageElement
            const at = (type: string, y: number) => image.dispatchEvent(new PointerEvent(type, {bubbles: true, clientX: 200, clientY: y, buttons: type === "pointerup" ? 0 : 1, pointerType: "mouse"}))
            at("pointerdown", 100)
            at("pointermove", 95)
            at("pointermove", 80)
        })
        assertEquals(Math.round((await state()).y - clicked.y), -20)
        await page.evaluate(() => {
            const image = document.querySelector("dialog.vtd-lightbox img") as HTMLImageElement
            image.dispatchEvent(new PointerEvent("pointerup", {bubbles: true, clientX: 200, clientY: 80, pointerType: "mouse"}))
            image.dispatchEvent(new MouseEvent("click", {bubbles: true, clientX: 200, clientY: 80}))
        })
        assertEquals((await state()).scale, 2)
        // The buttons and the keys go a step at a time, each stopping at its end
        await press("zoom-out")
        assertEquals((await state()).scale, 1.33)
        await press("zoom-out")
        assertEquals([(await state()).scale, (await state()).outOff], [1, true])
        await page.keyboard.press("+")
        assertEquals((await state()).scale, 1.5)
        for (let i = 0; i < 8; i++) {await press("zoom-in")}
        assertEquals((await state()).inOff, true)
        // Two fingers apart look closer, and together past fitted spring back to it
        await page.keyboard.press("0")
        const pinch = (from: number, to: number) => page.evaluate((from: number, to: number) => {
            const image = document.querySelector("dialog.vtd-lightbox img") as HTMLImageElement
            const at = (type: string, id: number, x: number) => image.dispatchEvent(new PointerEvent(type, {bubbles: true, pointerId: id, clientX: x, clientY: 100, pointerType: "touch"}))
            at("pointerdown", 1, 200 - from / 2)
            at("pointerdown", 2, 200 + from / 2)
            at("pointermove", 1, 200 - to / 2)
            at("pointermove", 2, 200 + to / 2)
            at("pointerup", 1, 200 - to / 2)
            at("pointerup", 2, 200 + to / 2)
        }, {args: [from, to]})
        await arrive()
        await pinch(40, 100)
        assertEquals((await state()).scale, 2.5)
        await arrive()
        await pinch(100, 20)
        assertEquals((await state()).scale, 1)
        // Closed while zoomed, it opens fitted next time
        await press("zoom-in")
        await page.keyboard.press("Escape")
        await afterMotion()
        await page.evaluate(() => { (document.querySelector("#default-lightbox") as HTMLAnchorElement).click() })
        assertEquals(await state(), fitted)
        await page.keyboard.press("Escape")
        await afterMotion()
    })

    itWrap("lightbox leaves a click asking for a new tab to the browser", "lightbox", "#default-lightbox", async (_selection: ElementHandle) => {
        const prevented = await page.evaluate(() => {
            const link = document.querySelector("#default-lightbox") as HTMLAnchorElement
            const click = new MouseEvent("click", {bubbles: true, cancelable: true, metaKey: true})
            // Stop the browser actually opening a tab, after the component has had its say
            let seen = false
            document.addEventListener("click", e => { seen = e.defaultPrevented; e.preventDefault() }, {once: true})
            link.dispatchEvent(click)
            return {seen, open: !!(document.querySelector("dialog.vtd-lightbox") as HTMLDialogElement | null)?.open}
        })
        assertEquals(prevented, {seen: false, open: false})
    })

    itWrap("popover opens on trigger click and closes on an outside click", "popover", "#default-popover", async (_selection: ElementHandle) => {
        const trigger = await page.$("#default-popover .vtd-popover-trigger")
        if (!trigger) {fail("ERROR: trigger not found")}
        await trigger.click()

        const opened = await page.waitForSelector("#default-popover .vtd-popover-content.vtd-popover-open")
        if (!opened) {fail("ERROR: popover did not open after clicking trigger")}

        await page.evaluate(() => { document.body.click() })

        const stillOpen = await page.$("#default-popover .vtd-popover-content.vtd-popover-open")
        if (stillOpen) {fail("ERROR: expected popover to close after an outside click")}
    })

    itWrap("a popover can be opened and closed by its content or the page, and says when", "popover", "#driven-popover", async (_selection: ElementHandle) => {
        const state = await page.evaluate(() => {
            const g = globalThis as unknown as {driven: {open: () => void, close: (restoreFocus?: boolean) => void, isOpen: () => boolean}, heard: {opened: number, closed: number}}
            const outside = document.createElement("button")
            document.body.appendChild(outside)
            outside.focus()
            const result: Record<string, unknown> = {starts: g.driven.isOpen()}
            g.driven.open()
            result.opened = g.driven.isOpen()
            result.focusInside = document.activeElement?.id === "driven-input"
            g.driven.open()
            result.heardOnce = g.heard.opened
            g.driven.close(true)
            result.closed = g.driven.isOpen()
            result.focusBack = document.activeElement === outside
            g.driven.close()
            result.heardClosedOnce = g.heard.closed
            // However it closes, it says so
            g.driven.open()
            document.body.click()
            result.outsideHeard = g.heard.closed
            g.driven.open()
            document.getElementById("driven-input")!.dispatchEvent(new KeyboardEvent("keydown", {key: "Escape", bubbles: true}))
            result.escapeHeard = g.heard.closed
            outside.remove()
            return result
        })
        assertEquals(state, {starts: false, opened: true, focusInside: true, heardOnce: 1, closed: false, focusBack: true, heardClosedOnce: 1, outsideHeard: 2, escapeHeard: 3})
    })

    itWrap("a popover's bubble lines up with the end of the trigger it was asked to, and auto runs into the page", "popover", "#align-end-popover", async (_selection: ElementHandle) => {
        await page.setViewportSize({width: 1000, height: 600})
        try {
            const state = await page.evaluate(() => {
                const measure = (id: string) => {
                    const root = document.getElementById(id) as HTMLElement
                    ;(root.querySelector(".vtd-popover-trigger") as HTMLElement).click()
                    const bubble = root.querySelector(".vtd-popover-content")!.getBoundingClientRect()
                    const trigger = root.getBoundingClientRect()
                    document.body.click()
                    return {left: bubble.left - trigger.left, right: bubble.right - trigger.right}
                }
                return {end: measure("align-end-popover"), autoRight: measure("auto-right-popover"), autoLeft: measure("auto-left-popover"), start: measure("default-popover")}
            })
            assertEquals(Math.abs(state.end.right) < 1, true)
            assertEquals(state.end.left < 0, true)
            assertEquals(Math.abs(state.start.left) < 1, true)
            assertEquals(state.start.right > 0, true)
            // Each runs into the page. Against the page's edge they keep their margin from it
            assertEquals(state.autoRight.left < 0 && state.autoRight.right <= 0, true)
            assertEquals(state.autoLeft.right > 0 && state.autoLeft.left >= 0, true)
        } finally {
            await page.setViewportSize({width: 400, height: 200})
        }
    })

    itWrap("an open popover is placed again when what holds it changes size, with no resize of the window", "popover", "#holder-popover", async (_selection: ElementHandle) => {
        await page.setViewportSize({width: 800, height: 600})
        try {
            const start = await page.evaluate(() => {
                const root = document.getElementById("holder-popover") as HTMLElement
                ;(root.querySelector(".vtd-popover-trigger") as HTMLElement).click()
                const bubble = root.querySelector(".vtd-popover-content") as HTMLElement
                return {slide: bubble.style.translate, right: bubble.getBoundingClientRect().right, page: document.documentElement.clientWidth}
            })
            // At the page's right edge it has slid in, to stay on the page
            const sideways = (slide: string) => parseFloat(slide) || 0
            assertEquals(sideways(start.slide) < 0, true)
            assertEquals(start.right <= start.page, true)
            await page.evaluate(() => {
                (document.getElementById("holder-row") as HTMLElement).style.width = "50%"
            })
            await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 100)))
            await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
            const after = await page.evaluate(() => (document.querySelector("#holder-popover .vtd-popover-content") as HTMLElement).style.translate)
            // Its trigger is mid-page now, with room for all of it, so the slide has nothing left to do
            assertEquals(sideways(after), 0)
        } finally {
            await page.setViewportSize({width: 400, height: 200})
        }
    })

    itWrap("a popover asked to scrolls shortens to the room there is, and one not asked doesn't", "popover", "#scrolling-popover", async (_selection: ElementHandle) => {
        await page.setViewportSize({width: 600, height: 400})
        try {
            const state = await page.evaluate(() => {
                const root = document.getElementById("scrolling-popover") as HTMLElement
                ;(root.querySelector(".vtd-popover-trigger") as HTMLElement).click()
                const bubble = root.querySelector(".vtd-popover-content") as HTMLElement
                const box = bubble.getBoundingClientRect()
                return {bottom: box.bottom, height: innerHeight, shortened: bubble.style.maxHeight !== ""}
            })
            assertEquals(state.shortened, true)
            assertEquals(state.bottom <= state.height, true)
        } finally {
            await page.setViewportSize({width: 400, height: 200})
        }
    })

    itWrap("popconfirm opens on trigger click and calls onConfirm when confirmed", "popconfirm", "#default-popconfirm", async (_selection: ElementHandle) => {
        const trigger = await page.$("#default-popconfirm .vtd-popconfirm-trigger")
        if (!trigger) {fail("ERROR: trigger not found")}
        await trigger.click()

        const opened = await page.waitForSelector("#default-popconfirm .vtd-popconfirm-content.vtd-popconfirm-open")
        if (!opened) {fail("ERROR: popconfirm did not open after clicking trigger")}

        const confirmClosed = await page.evaluate(() => {
            const buttons = document.querySelectorAll("#default-popconfirm .vtd-popconfirm-actions button")
            const confirmButton = buttons[buttons.length - 1] as HTMLElement | undefined
            confirmButton?.click()
            return !document.querySelector("#default-popconfirm .vtd-popconfirm-content.vtd-popconfirm-open")
        })
        if (!confirmClosed) {fail("ERROR: expected popconfirm to close after clicking confirm")}
    })

    itWrap("popconfirm in a scrolling box opens in view, and a scroll closes it", "popconfirm", ".edge-popconfirm", async (_selection: ElementHandle) => {
        const state = await page.evaluate(() => {
            const scope = document.querySelector("#showcase-theme-light") as HTMLElement
            const box = scope.querySelector(".edge-scroller") as HTMLElement
            box.scrollLeft = box.scrollWidth
            const wrapper = scope.querySelector(".edge-popconfirm") as HTMLElement
            ;(wrapper.querySelector(".vtd-popconfirm-trigger") as HTMLElement).click()
            const bubble = wrapper.querySelector(".vtd-popconfirm-content") as HTMLElement
            const r = bubble.getBoundingClientRect()
            const opened = {
                open: bubble.classList.contains("vtd-popconfirm-open"),
                inView: r.width > 0 && r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight,
                topLayer: typeof bubble.showPopover !== "function" || bubble.matches(":popover-open")
            }
            box.dispatchEvent(new Event("scroll"))
            return {...opened, closedOnScroll: !bubble.classList.contains("vtd-popconfirm-open")}
        })
        assertEquals(state, {open: true, inView: true, topLayer: true, closedOnScroll: true})
    })

    itWrap("modal closes on confirm unless the handler keeps it open", "modal", "#closing-modal", async (_selection: ElementHandle) => {
        // Open each, click its confirm button (the last button in the dialog), and read whether it is still open
        const openAfterConfirm = (id: string) => page.evaluate((id: string) => {
            const dialog = document.querySelector(`#${id} dialog`) as HTMLDialogElement
            dialog.showModal()
            const buttons = dialog.querySelectorAll("button")
            ;(buttons[buttons.length - 1] as HTMLElement).click()
            // Closing is a fade first: a modal on its way out counts as closed
            const open = dialog.open && !dialog.classList.contains("vtd-modal-closing")
            dialog.close()
            return open
        }, {args: [id]})
        for (let round = 0; round < 3; round++) {
            // Each round after the confirm buttons' minimum busy time (500ms, Button's minLoadingMs) - a
            // confirm clicked again sooner is a repeat, and ignored
            if (round > 0) {await new Promise(r => setTimeout(r, 600))}
            if (await openAfterConfirm("closing-modal")) {fail("ERROR: expected done() to close the modal")}
            if (!(await openAfterConfirm("keep-open-modal"))) {fail("ERROR: expected done({keepOpen: true}) to leave the modal open")}
            if (await openAfterConfirm("plain-modal")) {fail("ERROR: expected confirm with no handler to close the modal")}
        }
    })

    itWrap("a modal's disabled confirm says why, and only while it's disabled", "modal", "#reason-modal", async (_selection: ElementHandle) => {
        const read = () => page.evaluate(() => {
            const dialog = document.querySelector("#reason-modal dialog") as HTMLDialogElement
            const buttons = dialog.querySelectorAll("button")
            const confirm = buttons[buttons.length - 1] as HTMLButtonElement
            const wrapper = confirm.closest(".vtd-tooltip-when-disabled")
            const bubble = wrapper?.querySelector(":scope > .vtd-tooltip") as HTMLElement | null
            return {
                wrapped: !!wrapper,
                reason: bubble?.textContent ?? null,
                describedBy: bubble !== null && confirm.getAttribute("aria-describedby") === bubble.id,
                disabled: confirm.disabled,
                // The bubble shows on the wrapper's focus only while the button inside is disabled
                shows: (() => {
                    (wrapper as HTMLElement | null)?.focus()
                    const style = bubble ? getComputedStyle(bubble) : undefined
                    const visible = style !== undefined && style.display !== "none" && style.visibility === "visible"
                    ;(wrapper as HTMLElement | null)?.blur()
                    return visible
                })()
            }
        })
        // Transitions never advance in this suite, so they are switched off to read the end state
        await page.evaluate(() => {
            const style = document.createElement("style")
            style.textContent = "*,*::before,*::after{transition:none !important}"
            document.head.append(style)
            ;(document.querySelector("#reason-modal dialog") as HTMLDialogElement).showModal()
        })
        const disabled = await read()
        assertEquals(disabled, {wrapped: true, reason: "Pick someone first", describedBy: true, disabled: true, shows: true})
        // Enabled through the Modal's own method, the reason stays out of the way
        await page.evaluate(() => (globalThis as unknown as {__reasonModal: {setConfirmDisabled: (d: boolean) => void}}).__reasonModal.setConfirmDisabled(false))
        const enabled = await read()
        assertEquals({disabled: enabled.disabled, shows: enabled.shows}, {disabled: false, shows: false})
        await page.evaluate(() => (document.querySelector("#reason-modal dialog") as HTMLDialogElement).close())
    })

    itWrap("a modal's title is its heading and its name, and its footer buttons stand apart", "modal", "#plain-modal", async (_selection: ElementHandle) => {
        const r = await page.evaluate(() => {
            const d = document.querySelector("#plain-modal dialog") as HTMLDialogElement
            d.showModal()
            const title = d.querySelector(".vtd-modal-title") as HTMLElement
            const [cancel, confirm] = [...d.querySelectorAll(".vtd-modal-footer > *")].map(e => e.getBoundingClientRect())
            const out = {
                tag: title.tagName,
                labelled: title.id !== "" && d.getAttribute("aria-labelledby") === title.id,
                weight: Number(getComputedStyle(title).fontWeight),
                scale: parseFloat(getComputedStyle(title).fontSize) / parseFloat(getComputedStyle(d).fontSize),
                gap: confirm.left - cancel.right
            }
            d.close()
            return out
        })
        assertEquals([r.tag, r.labelled], ["H2", true])
        if (r.weight < 600 || r.scale < 1.2) {fail(`ERROR: the title isn't larger and bold: ${JSON.stringify(r)}`)}
        if (r.gap < 6) {fail(`ERROR: the footer buttons touch: ${JSON.stringify(r)}`)}
        // Every modal's title has an id of its own
        const ids = await page.evaluate(() => [...document.querySelectorAll(".vtd-modal-title")].map(t => t.id))
        assertEquals(new Set(ids).size, ids.length)
    })

    itWrap("a modal's close button stays at the end when the page gives its headings margins", "modal", "#plain-modal", async (_selection: ElementHandle) => {
        const r = await page.evaluate(() => {
            // A page's own rule, outside the library's layer, as a site's stylesheet is
            const style = document.createElement("style")
            style.textContent = "h2{margin:1.5em 0 0.75em}"
            document.head.append(style)
            const d = document.querySelector("#plain-modal dialog") as HTMLDialogElement
            d.showModal()
            const bar = (d.querySelector(".vtd-modal-title-bar") as HTMLElement).getBoundingClientRect()
            const close = (d.querySelector(".vtd-modal-close") as HTMLElement).getBoundingClientRect()
            const out = {closeToEnd: Math.round(bar.right - close.right)}
            d.close()
            style.remove()
            return out
        })
        assertEquals(r, {closeToEnd: 0})
    })

    itWrap("a drawer's title is its heading and its name", "drawer", "#showcase-theme-light", async (_selection: ElementHandle) => {
        const r = await page.evaluate(() => [...document.querySelectorAll("#showcase-theme-light .vtd-drawer")].map(d => {
            const title = d.querySelector(".vtd-drawer-title")
            return [title?.tagName, !!title && d.getAttribute("aria-labelledby") === title.id]
        }))
        assertEquals(r, [["H2", true], ["H2", true]])
    })

    itWrap("a modal's close button is named by its closeLabel, and only then", "modal", "dialog", async (_selection: ElementHandle) => {
        // The first modal on the page is the base one, given closeLabel "Close"; the rest give none, and get no name rather than an English default
        const names = await page.evaluate(() => [...document.querySelectorAll(".vtd-modal-close")].map(b => b.getAttribute("aria-label")))
        assertEquals(names[0], "Close")
        if (names.slice(1).some(n => n !== null)) {fail(`ERROR: a modal without closeLabel named its close button: ${JSON.stringify(names)}`)}
    })

    itWrap("a progress bar is named by its label, and only then", "progress", "#default-progress", async (_selection: ElementHandle) => {
        // The light gallery's first bar is given label "Storage used"; the rest give none
        const names = await page.evaluate(() => [...document.querySelectorAll("#showcase-theme-light .vtd-progress")].map(b => b.getAttribute("aria-label")))
        assertEquals(names[0], "Storage used")
        if (names.slice(1).some(n => n !== null)) {fail(`ERROR: a progress bar without label was named: ${JSON.stringify(names)}`)}
    })

    itWrap("a modal fades out on Escape before it closes, with nothing inside it laid out again", "modal", "#plain-modal", async (_selection: ElementHandle) => {
        await page.evaluate(() => (document.querySelector("#plain-modal dialog") as HTMLDialogElement).showModal())
        const settled = await page.evaluate(async () => {
            await new Promise(r => setTimeout(r, 400))
            const dialog = document.querySelector("#plain-modal dialog") as HTMLDialogElement
            return [dialog.offsetWidth, dialog.offsetHeight]
        })
        await page.keyboard.press("Escape")
        const states = await page.evaluate(async () => {
            const dialog = document.querySelector("#plain-modal dialog") as HTMLDialogElement
            // offsetWidth and offsetHeight are the laid-out box, which a transform doesn't change
            const during = {open: dialog.open, fading: dialog.classList.contains("vtd-modal-closing"), size: [dialog.offsetWidth, dialog.offsetHeight]}
            await new Promise(r => setTimeout(r, 500))
            return {during, after: {open: dialog.open, fading: dialog.classList.contains("vtd-modal-closing")}}
        })
        if (!states.during.open || !states.during.fading) {fail(`ERROR: expected Escape to fade the modal out first: ${JSON.stringify(states.during)}`)}
        assertEquals(states.during.size, settled, "ERROR: the modal's layout changed while it faded")
        if (states.after.open || states.after.fading) {fail(`ERROR: expected the modal closed once it had faded: ${JSON.stringify(states.after)}`)}
    })

    itWrap("modal leaves its footer cancel button out when showCancelButton is false", "modal", "#no-cancel-modal", async (_selection: ElementHandle) => {
        const footerButtons = (id: string) => page.evaluate((id: string) => {
            const dialog = document.querySelector(`#${id} dialog`) as HTMLDialogElement
            // The footer is the dialog's last child; the title bar's close button is elsewhere
            return (dialog.lastElementChild as HTMLElement).querySelectorAll("button").length
        }, {args: [id]})
        assertEquals(await footerButtons("no-cancel-modal"), 1)
        assertEquals(await footerButtons("plain-modal"), 2)
    })

    itWrap("collapse toggles open on its header click", "collapse", "#default-collapse", async (_selection: ElementHandle) => {
        const isOpen = () => page.evaluate(() => (document.querySelector("#default-collapse details") as HTMLDetailsElement | null)?.open)
        const clickHeader = () => page.evaluate(() => (document.querySelector("#default-collapse summary") as HTMLElement | null)?.click())

        if (await isOpen()) {fail("ERROR: expected collapse to start closed")}
        await clickHeader()
        if (!(await isOpen())) {fail("ERROR: expected collapse to open after clicking its header")}
    })

    itWrap("carousel advances to the next slide on the next-arrow click", "carousel", "#default-carousel", async (_selection: ElementHandle) => {
        const slideText = () => page.evaluate(() => document.querySelector("#default-carousel .vtd-carousel-slide-active")?.textContent)
        const clickNext = () => page.evaluate(() => (document.querySelector("#default-carousel .vtd-carousel-nav-next") as HTMLElement | null)?.click())

        const before = await slideText()
        if (before != "Slide 1") {fail(`ERROR: expected carousel to start on Slide 1, was: ${before}`)}
        await clickNext()
        const after = await slideText()
        if (after != "Slide 2") {fail(`ERROR: expected carousel to advance to Slide 2, was: ${after}`)}
    })

    itWrap("carousel keeps an off-screen slide's content (and its state) mounted instead of rebuilding it", "carousel", "#default-carousel", async (_selection: ElementHandle) => {
        // Navigate to the 4th slide (index 3, which holds a real TextBox) and type into it.
        await page.evaluate(() => {
            const dots = document.querySelectorAll("#default-carousel .vtd-carousel-dot")
            ;(dots[3] as HTMLElement)?.click()
        })
        await page.evaluate(() => {
            const input = document.querySelector("#slide-4-input") as HTMLInputElement
            input.value = "typed value"
            input.dispatchEvent(new Event("input", {bubbles: true}))
        })

        // Navigate away and back.
        await page.evaluate(() => {
            const dots = document.querySelectorAll("#default-carousel .vtd-carousel-dot")
            ;(dots[0] as HTMLElement)?.click()
        })
        // Still in the document and no longer the current slide. Whether it's hidden yet depends on
        // its push having finished, which a transition in this suite never does.
        const offScreen = await page.evaluate(() => {
            const slide = document.getElementById("slide-4-input")?.closest(".vtd-carousel-slide")
            return !!slide?.isConnected && !slide.classList.contains("vtd-carousel-slide-active")
        })
        if (!offScreen) {fail("ERROR: expected the off-screen slide to be kept, not removed, and not marked current")}
        await page.evaluate(() => {
            const dots = document.querySelectorAll("#default-carousel .vtd-carousel-dot")
            ;(dots[3] as HTMLElement)?.click()
        })

        const valueAfterNavigatingBack = await page.evaluate(() => (document.getElementById("slide-4-input") as HTMLInputElement)?.value)
        if (valueAfterNavigatingBack != "typed value") {fail(`ERROR: expected the typed value to survive navigating away and back, got: ${valueAfterNavigatingBack}`)}
    })

    // Each step pushes the new slide in and leaves the old one going, inert and hidden from assistive
    // technology. The next step finishes the last at once, so one slide is ever leaving - three times
    // over, and a quick step back leaves the returning slide showing, not hidden.
    itWrap("carousel pushes each new slide in and finishes the last push at the next step", "carousel", "#default-carousel", async (_selection: ElementHandle) => {
        const steps = await page.evaluate(`(() => {
            const carousel = document.querySelector("#showcase-theme-light #default-carousel")
            const next = carousel.querySelector(".vtd-carousel-nav-next")
            const prev = carousel.querySelector(".vtd-carousel-nav-prev")
            const read = () => {
                const slides = [...carousel.querySelectorAll(".vtd-carousel-slide")]
                const active = slides.filter(s => s.classList.contains("vtd-carousel-slide-active"))
                const leaving = slides.filter(s => s.hasAttribute("data-vtd-leaving"))
                return {
                    active: active.map(s => s.textContent),
                    pushedIn: active.every(s => s.getAnimations().some(a => a.id === "vtd-push-in")),
                    leaving: leaving.length,
                    leavingInert: leaving.every(s => s.inert && s.getAttribute("aria-hidden") === "true"),
                    shown: slides.filter(s => !s.hasAttribute("hidden")).length
                }
            }
            const out = []
            for (let i = 0; i < 3; i++) {next.click(); out.push(read())}
            prev.click()
            out.push(read())
            return JSON.stringify(out)
        })()`)
        const result = JSON.parse(steps as string)
        for (const step of result.slice(0, 3)) {
            assertEquals({pushedIn: step.pushedIn, leaving: step.leaving, leavingInert: step.leavingInert, shown: step.shown}, {pushedIn: true, leaving: 1, leavingInert: true, shown: 2})
        }
        assertEquals(result.map((r: {active: string[]}) => r.active[0]), ["Slide 2", "Slide 3", result[2].active[0], "Slide 3"])
        assertEquals(result[3].shown, 2)
    })

    // A file dropped on the zone fills its input and fires change, as picking one does; a drop of
    // two on a single-file zone keeps the first, and the drag shows the hover state until it leaves.
    itWrap("upload takes a dropped file into its input and fires change", "upload", "#default-upload", async (_selection: ElementHandle) => {
        const out = await page.evaluate(`(() => {
            const zone = document.querySelector("#showcase-theme-light #default-upload .vtd-upload")
            const input = zone.querySelector("input")
            const names = []
            input.addEventListener("change", () => names.push([...input.files].map(f => f.name).join(",")))
            const files = new DataTransfer()
            files.items.add(new File(["a"], "one.png", {type: "image/png"}))
            files.items.add(new File(["b"], "two.png", {type: "image/png"}))
            const fire = type => {
                const e = new DragEvent(type, {bubbles: true, cancelable: true, dataTransfer: files})
                zone.dispatchEvent(e)
                return e.defaultPrevented
            }
            const overTaken = fire("dragover")
            const shownOver = zone.classList.contains("vtd-upload-over")
            const dropTaken = fire("drop")
            return JSON.stringify({overTaken, shownOver, dropTaken, names, after: zone.classList.contains("vtd-upload-over")})
        })()`)
        assertEquals(JSON.parse(out as string), {overTaken: true, shownOver: true, dropTaken: true, names: ["one.png"], after: false})
    })

    itWrap("command palette filters by search and selects the highlighted item on Enter", "command", "#open-command-btn", async (selection: ElementHandle) => {
        await selection.click()

        const opened = await page.waitForSelector(".vtd-command[open]")
        if (!opened) {fail("ERROR: command palette did not open after clicking trigger")}

        await page.evaluate(() => {
            const input = document.querySelector(".vtd-command-input") as HTMLInputElement
            input.value = "settings"
            input.dispatchEvent(new Event("input", {bubbles: true}))
        })

        const filteredCount = await page.evaluate(() => document.querySelectorAll(".vtd-command-item:not([hidden])").length)
        if (filteredCount != 1) {fail(`ERROR: expected search for "settings" to filter to 1 item, got: ${filteredCount}`)}

        await page.evaluate(() => {
            const input = document.querySelector(".vtd-command-input") as HTMLInputElement
            input.dispatchEvent(new KeyboardEvent("keydown", {key: "Enter", bubbles: true}))
        })

        const lastPicked = await page.waitForSelector("#last-picked-command")
        if (!lastPicked) {fail("ERROR: last-picked-command element not found")}
        assertEquals(await lastPicked.innerText(), "Last picked: Open settings")

        const stillOpen = await page.$(".vtd-command[open]")
        if (stillOpen) {fail("ERROR: expected command palette to close after picking an item")}
    })

    itWrap("data-table sorts on header click through the asc/desc/cleared cycle", "data-table", "#default-data-table", async (_selection: ElementHandle) => {
        const firstColumnValues = () => page.evaluate(() => {
            const root = document.getElementById("default-data-table") as HTMLElement
            return Array.from(root.querySelectorAll("tbody tr")).map(row => row.querySelector("td")?.textContent)
        })
        const clickFirstHeader = () => page.evaluate(() => {
            const root = document.getElementById("default-data-table") as HTMLElement
            ;(root.querySelector(".vtd-data-table-sort-button") as HTMLElement).click()
        })

        const unsorted = await firstColumnValues()
        await clickFirstHeader()
        const ascending = await firstColumnValues()
        if (JSON.stringify(ascending) == JSON.stringify(unsorted)) {fail("ERROR: expected row order to change after clicking a sortable header")}
        if (JSON.stringify(ascending) != JSON.stringify([...ascending].sort())) {fail(`ERROR: expected ascending order, got: ${JSON.stringify(ascending)}`)}

        await clickFirstHeader()
        const descending = await firstColumnValues()
        // Page 1 of the full 27-row sort, not just a reversal of page 1 of the ascending sort
        // (this is a different, larger-valued subset once pagination only shows 5 of 27 rows) -
        // so check descending's own internal order rather than comparing it against `ascending`.
        if (JSON.stringify(descending) != JSON.stringify([...descending].sort().reverse())) {fail(`ERROR: expected descending order, got: ${JSON.stringify(descending)}`)}

        await clickFirstHeader()
        const cleared = await firstColumnValues()
        if (JSON.stringify(cleared) != JSON.stringify(unsorted)) {fail("ERROR: expected a 3rd header click to clear sorting back to original row order")}
    })

    itWrap("data-table column-visibility menu stays open across a checkbox click and closes on an outside click", "data-table", "#default-data-table", async (_selection: ElementHandle) => {
        // Regression test: the "Columns" button used to call a full refresh() to open the menu,
        // which tore down and rebuilt the wrapper element *while its own click event was still
        // bubbling* to the outside-click listener - so the listener compared the click's
        // (now-disconnected) target against the *new* wrapper, read that as "outside", and
        // closed the menu immediately after opening it.
        await page.evaluate(() => {
            const root = document.getElementById("default-data-table") as HTMLElement
            // Found by class, not by text: the button's content is consumer-supplied (the library
            // defaults it to a language-agnostic symbol), so matching on "Columns" would couple
            // this test to the gallery's demo copy.
            const columnsButton = root.querySelector(".vtd-data-table-column-menu-wrapper button") as HTMLElement | undefined
            columnsButton?.click()
        })
        const openRightAfterClick = await page.evaluate(() => {
            const root = document.getElementById("default-data-table") as HTMLElement
            return root.querySelector(".vtd-data-table-column-menu")?.classList.contains("vtd-data-table-column-menu-open")
        })
        if (!openRightAfterClick) {fail("ERROR: expected the column menu to stay open immediately after clicking its trigger")}

        const headerCountBefore = await page.evaluate(() => document.getElementById("default-data-table")!.querySelectorAll("th").length)
        await page.evaluate(() => {
            const root = document.getElementById("default-data-table") as HTMLElement
            // The first column ("Name") is non-hideable and renders a disabled, always-checked
            // entry here - so target the first *toggleable* checkbox instead of just the first one.
            ;(root.querySelector(".vtd-data-table-column-menu input[type=checkbox]:not(:disabled)") as HTMLInputElement).click()
        })
        const headerCountAfter = await page.evaluate(() => document.getElementById("default-data-table")!.querySelectorAll("th").length)
        if (headerCountAfter >= headerCountBefore) {fail(`ERROR: expected unchecking a hideable column to remove a header, was ${headerCountBefore} -> ${headerCountAfter}`)}
        const stillOpenAfterCheckbox = await page.evaluate(() => {
            const root = document.getElementById("default-data-table") as HTMLElement
            return root.querySelector(".vtd-data-table-column-menu")?.classList.contains("vtd-data-table-column-menu-open")
        })
        if (!stillOpenAfterCheckbox) {fail("ERROR: expected the column menu to stay open after toggling a column checkbox")}

        await page.evaluate(() => { document.body.click() })
        const openAfterOutsideClick = await page.evaluate(() => {
            const root = document.getElementById("default-data-table") as HTMLElement
            return root.querySelector(".vtd-data-table-column-menu")?.classList.contains("vtd-data-table-column-menu-open")
        })
        if (openAfterOutsideClick) {fail("ERROR: expected the column menu to close on an outside click")}
    })

    itWrap("data-table non-hideable column shows as a disabled, checked entry that can't be unchecked", "data-table", "#default-data-table", async (_selection: ElementHandle) => {
        await page.evaluate(() => {
            const root = document.getElementById("default-data-table") as HTMLElement
            // Found by class, not by text: the button's content is consumer-supplied (the library
            // defaults it to a language-agnostic symbol), so matching on "Columns" would couple
            // this test to the gallery's demo copy.
            const columnsButton = root.querySelector(".vtd-data-table-column-menu-wrapper button") as HTMLElement | undefined
            columnsButton?.click()
        })
        const firstCheckboxState = await page.evaluate(() => {
            const root = document.getElementById("default-data-table") as HTMLElement
            const checkbox = root.querySelector(".vtd-data-table-column-menu input[type=checkbox]") as HTMLInputElement
            return {checked: checkbox.checked, disabled: checkbox.disabled}
        })
        if (!firstCheckboxState.checked || !firstCheckboxState.disabled) {fail(`ERROR: expected the non-hideable column's entry to be checked and disabled, got: ${JSON.stringify(firstCheckboxState)}`)}

        const headerCountBefore = await page.evaluate(() => document.getElementById("default-data-table")!.querySelectorAll("th").length)
        await page.evaluate(() => {
            const root = document.getElementById("default-data-table") as HTMLElement
            ;(root.querySelector(".vtd-data-table-column-menu input[type=checkbox]") as HTMLInputElement).click()
        })
        const headerCountAfter = await page.evaluate(() => document.getElementById("default-data-table")!.querySelectorAll("th").length)
        if (headerCountAfter != headerCountBefore) {fail(`ERROR: expected clicking the disabled entry to leave the header count unchanged, was ${headerCountBefore} -> ${headerCountAfter}`)}
    })

    itWrap("data-table page-size control changes how many rows are displayed per page", "data-table", "#default-data-table", async (_selection: ElementHandle) => {
        const bodyRowCount = () => page.evaluate(() => document.getElementById("default-data-table")!.querySelectorAll("tbody tr").length)

        const initialRowCount = await bodyRowCount()
        if (initialRowCount != 5) {fail(`ERROR: expected the initial pageSize of 5 to show 5 rows, got ${initialRowCount}`)}

        await page.evaluate(() => {
            const root = document.getElementById("default-data-table") as HTMLElement
            const select = root.querySelector(".vtd-data-table-page-size select") as HTMLSelectElement
            select.value = "10"
            select.dispatchEvent(new Event("change", {bubbles: true}))
        })
        const updatedRowCount = await bodyRowCount()
        if (updatedRowCount != 10) {fail(`ERROR: expected choosing a page size of 10 to show 10 rows, got ${updatedRowCount}`)}
    })

    itWrap("data-table shows its page-size control only with more rows than the smallest page", "data-table", "#short-data-table", async (_selection: ElementHandle) => {
        const controls = await page.evaluate(() => ({
            short: document.querySelectorAll("#short-data-table .vtd-data-table-page-size select").length,
            shortFooter: document.querySelector("#short-data-table .vtd-data-table-footer")?.childElementCount,
            long: document.querySelectorAll("#default-data-table .vtd-data-table-page-size select").length
        }))
        if (controls.short != 0) {fail("ERROR: expected no page-size control on a table with fewer rows than the smallest page")}
        if (controls.shortFooter != 0) {fail(`ERROR: expected an empty footer on a one-page table, got ${controls.shortFooter} children`)}
        if (controls.long == 0) {fail("ERROR: expected the page-size control on a table with more rows than the smallest page")}
        const gap = await page.evaluate(() => getComputedStyle(document.querySelector("#default-data-table .vtd-data-table-footer")!).marginTop)
        if (gap == "0px") {fail("ERROR: expected a gap between the table and its footer")}
    })

    itWrap("select-menu opens on trigger click, selects a rich option by click, and closes", "select-menu", "#default-select-menu .vtd-select-menu-trigger", async (selection: ElementHandle) => {
        await selection.click()
        const isOpen = await page.evaluate(() => document.querySelector("#default-select-menu .vtd-select-menu-panel")?.classList.contains("vtd-select-menu-panel-open"))
        if (!isOpen) {fail("ERROR: expected panel to open after clicking trigger")}

        await page.evaluate(() => {
            const options = Array.from(document.querySelectorAll("#default-select-menu .vtd-select-menu-option"))
            const casey = options.find(el => el.textContent?.includes("Casey Diaz")) as HTMLElement | undefined
            casey?.click()
        })

        const valueText = await page.evaluate(() => document.querySelector("#default-select-menu .vtd-select-menu-value")?.textContent)
        if (!valueText?.includes("Casey Diaz")) {fail(`ERROR: expected the trigger to show the selected option's rendered content, got: ${valueText}`)}

        const stillOpen = await page.evaluate(() => document.querySelector("#default-select-menu .vtd-select-menu-panel")?.classList.contains("vtd-select-menu-panel-open"))
        if (stillOpen) {fail("ERROR: expected panel to close after selecting an option")}
    })

    itWrap("select-menu keyboard navigation (ArrowDown + Enter) changes selection", "select-menu", "#preselected-select-menu .vtd-select-menu-trigger", async (selection: ElementHandle) => {
        await selection.click()

        await page.evaluate(() => {
            const trigger = document.querySelector("#preselected-select-menu .vtd-select-menu-trigger") as HTMLElement
            trigger.dispatchEvent(new KeyboardEvent("keydown", {key: "ArrowDown", bubbles: true}))
        })
        await page.evaluate(() => {
            const trigger = document.querySelector("#preselected-select-menu .vtd-select-menu-trigger") as HTMLElement
            trigger.dispatchEvent(new KeyboardEvent("keydown", {key: "Enter", bubbles: true}))
        })

        const valueText = await page.evaluate(() => document.querySelector("#preselected-select-menu .vtd-select-menu-value")?.textContent)
        if (!valueText?.includes("Casey Diaz")) {fail(`ERROR: expected ArrowDown+Enter from the preselected "Alex Baker" to select "Casey Diaz", got: ${valueText}`)}
    })

    itWrap("select-menu disabled option can't be selected by click", "select-menu", "#default-select-menu .vtd-select-menu-trigger", async (selection: ElementHandle) => {
        await selection.click()
        await page.evaluate(() => {
            const options = Array.from(document.querySelectorAll("#default-select-menu .vtd-select-menu-option"))
            const morgan = options.find(el => el.textContent?.includes("Morgan Lee")) as HTMLElement | undefined
            morgan?.click()
        })

        const valueText = await page.evaluate(() => document.querySelector("#default-select-menu .vtd-select-menu-value")?.textContent)
        if (valueText?.includes("Morgan Lee")) {fail("ERROR: expected clicking a disabled option not to select it")}

        const stillOpen = await page.evaluate(() => document.querySelector("#default-select-menu .vtd-select-menu-panel")?.classList.contains("vtd-select-menu-panel-open"))
        if (!stillOpen) {fail("ERROR: expected the panel to remain open after clicking a disabled option")}
    })

    itWrap("select-menu closes on an outside click", "select-menu", "#default-select-menu .vtd-select-menu-trigger", async (selection: ElementHandle) => {
        await selection.click()
        const openedRightAfterClick = await page.evaluate(() => document.querySelector("#default-select-menu .vtd-select-menu-panel")?.classList.contains("vtd-select-menu-panel-open"))
        if (!openedRightAfterClick) {fail("ERROR: expected panel to open after clicking trigger")}

        await page.evaluate(() => { document.body.click() })
        const openAfterOutsideClick = await page.evaluate(() => document.querySelector("#default-select-menu .vtd-select-menu-panel")?.classList.contains("vtd-select-menu-panel-open"))
        if (openAfterOutsideClick) {fail("ERROR: expected panel to close on an outside click")}
    })

    /**
     * Polls an in-page predicate until it holds, instead of sleeping a fixed amount.
     *
     * The async-data-table tests assert on state that arrives after a network-ish round trip, and
     * a fixed sleep tuned on a single test is simply wrong inside the full suite, where everything
     * runs slower - two of these failed that way before this helper existed. Returns false on
     * timeout so the caller can `fail()` with a useful message rather than a bare timeout.
     */
    const waitForCondition = async (expression: string, timeoutMs = 5000): Promise<boolean> => {
        const deadline = Date.now() + timeoutMs
        while (Date.now() < deadline) {
            if (await page.evaluate(expression)) {
                return true
            }
            await new Promise(resolve => setTimeout(resolve, 50))
        }
        return false
    }

    /**
     * Rows that actually hold data in one gallery table - the loading/empty/error status row is a
     * single spanning cell, so it's filtered out.
     *
     * `getElementById`, never `querySelectorAll("#id ...")`: every gallery page renders its
     * component twice, once in a light container and once in a dark one, so each id genuinely
     * exists twice in the document. A `querySelectorAll` id selector matches *both* copies, which
     * silently mixes the copy the test is driving with the untouched one - it looks like a
     * component bug and is a test bug.
     */
    const dataRowsExpression = (id: string) =>
        `Array.from(document.getElementById("${id}").querySelectorAll("tbody tr"))
            .filter(row => !row.querySelector(".vtd-data-table-empty"))
            .map(row => row.innerText.replace(/\\s+/g, " ").trim())`

    itWrap("async-data-table discards a stale response that resolves after a newer one", "async-data-table", "#race-async-table", async (_selection: ElementHandle) => {
        // The gallery's loader for this table makes *shorter* searches slower on purpose, so the
        // request for "e" is still in flight when "riley" resolves and lands after it. Without the
        // sequence guard in AsyncDataTable the stale answer wins and the table contradicts its own
        // input box. This is the whole reason the component exists rather than each caller
        // hand-rolling the fetch, and it is invisible against a fast local backend.
        //
        // The two search strings must return genuinely *different* rows or the race is untestable:
        // an earlier draft used "ja" then "jam", which match exactly the same people in this data
        // set, so a stale response was indistinguishable from a fresh one and the test passed with
        // the guard deleted. "e" matches most rows; "riley" matches one person.
        const setSearch = (value: string) => page.evaluate(`(() => {
            const input = document.getElementById("race-async-table").querySelector(".vtd-data-table-search")
            input.value = ${JSON.stringify(value)}
            input.dispatchEvent(new Event("input", {bubbles: true}))
        })()`)

        // Let the initial load (search "", and therefore the slowest of all) settle first, so the
        // thing under test is the typed-query race rather than a straggling first paint.
        const booted = await waitForCondition(`${dataRowsExpression("race-async-table")}.length > 0`)
        if (!booted) {fail("ERROR: the race table never completed its initial load")}


        // 200ms apart, comfortably more than the 0ms debounce plus dispatch jitter, so the slow
        // request is definitely issued rather than being cancelled before it leaves.
        await setSearch("e")
        await new Promise(resolve => setTimeout(resolve, 200))
        await setSearch("riley")
        // Asserting once after a fixed sleep is fragile: how much of the initial (slowest) load is
        // still outstanding when the test starts depends on how long the page took to boot, which
        // differs between running this file alone and running it after thirty other tests. So
        // assert the property itself in two steps instead of guessing a timestamp.
        //
        // Step 1: wait for the *newest* query's answer to land ("riley" resolves fastest).
        const rowsMatch = `(rows => rows.length > 0 && rows.every(row => row.toLowerCase().includes("riley")))(${dataRowsExpression("race-async-table")})`
        const landed = await waitForCondition(rowsMatch)
        if (!landed) {
            const rows = await page.evaluate(dataRowsExpression("race-async-table"))
            fail(`ERROR: the newest query's rows never rendered, got: ${JSON.stringify(rows)}`)
        }

        // Step 2: wait past the slower, staler request's resolution and confirm it did *not*
        // overwrite what is on screen. This is the assertion the component exists to satisfy, and
        // it is the one that fails when the sequence guard is removed.
        // Wait for the *slow* query to actually come back, rather than sleeping a guessed amount.
        // A fixed sleep is unsound here: this runs in a headless browser that throttles timers
        // unpredictably - a 720ms fixture delay was measured taking 1476ms - so a sleep tuned to
        // pass locally reads the DOM just *before* the stale response lands and the test silently
        // stops testing anything. The fixture records each resolved query for exactly this.
        const staleLanded = await waitForCondition(`(window.__resolvedQueries || []).includes("e")`, 10000)
        if (!staleLanded) {fail("ERROR: the slow 'e' query never resolved, so the race was never exercised")}
        // Give the render that would follow it a moment to happen
        await new Promise(resolve => setTimeout(resolve, 150))
        const state = await page.evaluate(`(() => ({
            value: document.getElementById("race-async-table").querySelector(".vtd-data-table-search").value,
            rows: ${dataRowsExpression("race-async-table")}
        }))()`) as {value: string, rows: string[]}
        if (state.value != "riley") {fail(`ERROR: expected the input to hold "riley", got "${state.value}"`)}
        if (state.rows.length == 0) {fail("ERROR: expected rows matching 'riley' to still be shown")}
        const offenders = state.rows.filter(row => !row.toLowerCase().includes("riley"))
        if (offenders.length > 0) {fail(`ERROR: a stale response overwrote the newest - rows not matching "riley": ${JSON.stringify(offenders)}`)}
    })

    itWrap("data-table sorts by moving its rows, without drawing them again, and their Popconfirms still work", "data-table", "#moving-data-table", async (_selection: ElementHandle) => {
        const state = await page.evaluate(async () => {
            const wait = () => new Promise(resolve => setTimeout(resolve, 30))
            const table = document.querySelector("#showcase-theme-light #moving-data-table") as HTMLElement
            const rows = () => [...table.querySelectorAll(".vtd-data-table-rows tr")] as HTMLElement[]
            const before = rows()
            const names = () => rows().map(r => r.querySelector("td")!.textContent)
            const order = names()
            ;(table.querySelector(".vtd-data-table-sort-button") as HTMLElement).click()
            const after = rows()
            const moved = {
                sameRows: after.length === before.length && after.every(r => before.includes(r)),
                reordered: names().join() !== order.join(),
                sorted: names().join() === [...order].sort().join()
            }
            // Sorted twice more, a moved row's Popconfirm still opens, and closes on a click outside
            for (let i = 0; i < 2; i++) {(table.querySelector(".vtd-data-table-sort-button") as HTMLElement).click(); await wait()}
            const cell = rows()[0].querySelectorAll("td")[1] as HTMLElement
            ;(cell.querySelector("button") as HTMLElement).click()
            await wait()
            const opened = !!cell.querySelector(".vtd-popconfirm-open")
            document.body.click()
            await wait()
            return {...moved, opened, closedOnOutsideClick: !cell.querySelector(".vtd-popconfirm-open")}
        })
        assertEquals(state, {sameRows: true, reordered: true, sorted: true, opened: true, closedOnOutsideClick: true})
    })

    itWrap("data-table takes a row's listeners with it as it sorts, pages and searches", "data-table", "#popconfirm-data-table", async (_selection: ElementHandle) => {
        const state = await page.evaluate(async () => {
            const wait = () => new Promise(resolve => setTimeout(resolve, 30))
            const table = document.querySelector("#showcase-theme-light #popconfirm-data-table") as HTMLElement
            // One click listener a Popconfirm: what's on the page, against what's listening
            const extra = () => (globalThis as unknown as {__documentListeners: () => Record<string, number>}).__documentListeners().click - document.querySelectorAll(".vtd-popconfirm").length
            const baseline = extra()
            const sort = () => (table.querySelectorAll(".vtd-data-table-sort-button")[1] as HTMLElement).click()
            const next = () => {
                const buttons = table.querySelectorAll(".vtd-pagination button")
                ;(buttons[buttons.length - 1] as HTMLElement).click()
            }
            for (let i = 0; i < 5; i++) {sort(); await wait()}
            next(); await wait()
            next(); await wait()
            const search = table.querySelector("input") as HTMLInputElement
            for (const query of ["a", "al", "a", ""]) {
                search.value = query
                search.dispatchEvent(new Event("input", {bubbles: true}))
                await wait()
            }
            return {left: extra() - baseline}
        })
        assertEquals(state, {left: 0})
    })

    itWrap("components mount what they put on the page and unmount what they take off, and a one-page table hides what a search leaves out", "mount-aware", "#mount-aware", async (_selection: ElementHandle) => {
        // Every component here swaps consumer content in and out after it is on the page. Each
        // Probe counts itself while mounted, so after every step the Probes mounted must be the
        // Probes on the page, and no Component may be left mounted off it. Each step is a short
        // synchronous evaluate, with the waiting done here: a long in-page promise trips
        // Astral's evaluate deadline once the suite's tab is throttled.
        const sleep = (ms = 60) => new Promise(resolve => setTimeout(resolve, ms))
        const act = (js: string) => page.evaluate(`(() => {
            const click = selector => document.querySelector(selector).click()
            const type = (input, value) => { input.value = value; input.dispatchEvent(new Event("input", {bubbles: true})) }
            ${js}
        })()`)
        const check = async (step: string) => {
            const counts = await page.evaluate(`({...globalThis.__probes(), offPage: globalThis.__leaks().mountedOffPage.length})`) as {mounted: number, onPage: number, offPage: number}
            assertEquals(counts.mounted, counts.onPage, `${step}: every Probe on the page is mounted, and no other`)
            assertEquals(counts.offPage, 0, `${step}: nothing is left mounted off the page`)
        }
        await check("start")
        for (const index of [1, 2, 3]) {
            await act(`document.querySelectorAll("#probe-select [role=option]")[${index}].click()`)
            await sleep()
        }
        await check("select menu")
        await act(`const input = document.querySelector("#probe-combobox input"); input.focus(); input.dispatchEvent(new Event("focus"))`)
        for (const value of ["a", "an", "zz", ""]) {
            await act(`type(document.querySelector("#probe-combobox input"), ${JSON.stringify(value)})`)
            await sleep()
        }
        await check("combobox")
        await act(`click("#open-command")`)
        await sleep()
        for (const value of ["e", "el", "zz", ""]) {
            await act(`type(document.querySelector(".vtd-command-input"), ${JSON.stringify(value)})`)
            await sleep()
        }
        await act(`document.querySelector(".vtd-command").close()`)
        await check("command")
        for (let i = 0; i < 2; i++) {await act(`click("#progress-status")`); await sleep()}
        await check("progress")
        for (let i = 0; i < 2; i++) {await act(`click("#sidebar-items")`); await sleep()}
        await check("sidebar")
        await act(`click("#probe-alert .vtd-alert-dismiss"); click("#probe-tag .vtd-tag-remove")`)
        await sleep()
        await check("alert and tag")
        for (let i = 0; i < 2; i++) {await act(`click("#toast")`); await sleep()}
        await check("toasts shown")
        await act(`for (const dismiss of document.querySelectorAll(".vtd-toast-dismiss")) {dismiss.click()}`)
        for (let i = 0; i < 60 && await page.evaluate(`!!document.querySelector(".vtd-toast")`); i++) {await sleep(50)}
        await check("toasts gone")
        await act(`globalThis.__tableRowsBefore = [...document.querySelectorAll("#probe-table .vtd-data-table-rows tr")]`)
        const shown: number[] = []
        for (const value of ["a", "ap", "zz", ""]) {
            await act(`type(document.querySelector("#probe-table input"), ${JSON.stringify(value)})`)
            const expected = {"a": 3, "ap": 1, "zz": 0, "": 5}[value] as number
            let count = -1
            // The search waits for a pause in typing: wait for it, up to 3s
            for (let tries = 0; tries < 60; tries++) {
                count = await page.evaluate(`[...document.querySelectorAll("#probe-table .vtd-data-table-rows tr")].filter(row => !row.hidden && !row.querySelector(".vtd-data-table-empty")).length`) as number
                if (count === expected) {break}
                await sleep(50)
            }
            shown.push(count)
        }
        await check("table search")
        assertEquals(shown, [3, 1, 0, 5], "the search hides the rows that don't match, and shows them again")
        const same = await page.evaluate(`(() => { const rows = [...document.querySelectorAll("#probe-table .vtd-data-table-rows tr")]; return globalThis.__tableRowsBefore.every((row, index) => rows[index] === row) })()`)
        assertEquals(same, true, "a one-page table keeps its row elements through a search")
    })

    itWrap("async-data-table mounts what its rows render, so a popover in a cell closes on an outside click", "async-data-table", "#popover-async-table", async (_selection: ElementHandle) => {
        // The rows are put in after the table is already on the page, and are mounted: a Popover in
        // a cell adds its document click listener, and closes on a click outside it.
        const booted = await waitForCondition(`${dataRowsExpression("popover-async-table")}.length > 0`)
        if (!booted) {fail("ERROR: the popover table never loaded")}
        const openCount = `document.getElementById("popover-async-table").querySelectorAll(".vtd-popover-open").length`
        await page.evaluate(`document.getElementById("popover-async-table").querySelector(".vtd-popover-trigger button").click()`)
        assertEquals(await page.evaluate(openCount), 1, "the row's popover opens")
        await page.evaluate(`document.body.click()`)
        assertEquals(await page.evaluate(openCount), 0, "a click outside closes it")
    })

    itWrap("async-data-table labels its search box with DataTableThemeOptions.searchSymbol, and shows no label without one", "async-data-table", "#default-async-table", async (_selection: ElementHandle) => {
        const label = await page.evaluate(`(() => {
            const wrapper = document.getElementById("default-async-table").querySelector(".vtd-data-table-search-wrapper")
            return {tag: wrapper.tagName, label: wrapper.querySelector(".vtd-data-table-search-label") !== null}
        })()`)
        // A <label> around the box, so a word set as the symbol names the box and a click on it focuses it
        assertEquals(label, {tag: "LABEL", label: false})
    })

    itWrap("async-data-table keeps the search input focused across a reload", "async-data-table", "#default-async-table", async (_selection: ElementHandle) => {
        await page.evaluate(() => {
            const input = document.querySelector("#default-async-table .vtd-data-table-search") as HTMLInputElement
            input.focus()
            input.value = "eng"
            input.dispatchEvent(new Event("input", {bubbles: true}))
        })
        // Wait for the reload to actually land - asserting focus before anything re-rendered would
        // pass even if the component tore its own input down on every update.
        const reloaded = await waitForCondition(`${dataRowsExpression("default-async-table")}.every(row => row.toLowerCase().includes("eng"))
            && ${dataRowsExpression("default-async-table")}.length > 0`)
        if (!reloaded) {fail("ERROR: the table never reloaded for the 'eng' search")}
        const focused = await page.evaluate(() => document.activeElement == document.querySelector("#default-async-table .vtd-data-table-search"))
        if (!focused) {fail("ERROR: expected the search input to keep focus across an async reload")}
    })

    itWrap("async-data-table shows an error state when its loader rejects", "async-data-table", "#error-async-table", async (_selection: ElementHandle) => {
        // A rejected load that isn't caught renders as a convincing *empty* table, which reads as
        // "no results" rather than "this is broken" - so the distinction is worth a test.
        await page.evaluate(() => {
            const input = document.querySelector("#error-async-table .vtd-data-table-search") as HTMLInputElement
            input.value = "boom"
            input.dispatchEvent(new Event("input", {bubbles: true}))
        })
        const errored = await waitForCondition(`document.getElementById("error-async-table").querySelector(".vtd-data-table-empty")?.innerText.includes("Could not load")`)
        if (!errored) {
            const text = await page.evaluate(() => (document.querySelector("#error-async-table .vtd-data-table-empty") as HTMLElement | null)?.innerText ?? "")
            fail(`ERROR: expected the rendered error state, got: ${JSON.stringify(text)}`)
        }
    })

    itWrap("typography renders real heading elements whose size follows the level", "typography", "#typography-gallery", async (_selection: ElementHandle) => {
        // The point of Heading is that the outline and the visual hierarchy cannot disagree, so the
        // tag and the size both have to come from `level` - a styled <div> would pass a screenshot.
        const state = await page.evaluate(() => {
            const root = document.getElementById("typography-gallery") as HTMLElement
            const heads = Array.from(root.querySelectorAll("h1,h2,h3,h4,h5,h6")).slice(0, 6)
            return {
                tags: heads.map(h => h.tagName),
                sizes: heads.map(h => parseFloat(getComputedStyle(h).fontSize)),
                codeTag: (root.querySelector("#code-text") as HTMLElement).tagName,
                numeric: getComputedStyle(root.querySelector("#numeric-text") as HTMLElement).fontVariantNumeric,
                lastParaMargin: getComputedStyle(root.querySelector("#last-paragraph") as HTMLElement).marginBottom
            }
        })
        if (state.tags.join(",") != "H1,H2,H3,H4,H5,H6") {fail(`ERROR: expected real h1-h6, got ${state.tags}`)}
        for (let i = 1; i < state.sizes.length; i++) {
            if (state.sizes[i] > state.sizes[i - 1]) {
                fail(`ERROR: heading sizes must not increase with level, got ${JSON.stringify(state.sizes)}`)
            }
        }
        if (state.codeTag != "CODE") {fail(`ERROR: Text code should render a <code> element, got ${state.codeTag}`)}
        if (!state.numeric.includes("tabular-nums")) {fail(`ERROR: Text numeric should set tabular figures, got ${state.numeric}`)}
        if (state.lastParaMargin != "0px") {fail(`ERROR: a container's last Paragraph should drop its bottom margin, got ${state.lastParaMargin}`)}
    })

    itWrap("typography muted text is legible in both themes", "typography", "#typography-gallery", async (_selection: ElementHandle) => {
        // The trap this component exists to close: --text-alt is the *inverse* text colour, so
        // muted text styled with it is nearly invisible in dark mode. Check muted sits between the
        // page background and the body text in BOTH themes rather than collapsing into either.
        const luminance = (rgb: string) => {
            const parts = rgb.match(/[\d.]+/g)?.map(Number) ?? [0, 0, 0]
            const [r, g, b] = parts[0] <= 1 ? parts.map(v => v * 255) : parts
            return 0.2126 * r + 0.7152 * g + 0.0722 * b
        }
        for (const theme of ["light", "dark"]) {
            const colors = await page.evaluate(`(() => {
                const scope = document.querySelector('#showcase-theme-${theme}')
                const muted = scope.querySelector('#muted-text')
                const body = scope.querySelector('.vtd-paragraph')
                return {
                    muted: getComputedStyle(muted).color,
                    body: getComputedStyle(body).color,
                    background: getComputedStyle(scope).backgroundColor
                }
            })()`) as {muted: string, body: string, background: string}
            const m = luminance(colors.muted), b = luminance(colors.body), bg = luminance(colors.background)
            // Muted must be dimmer than body text but still clearly off the background
            if (Math.abs(m - bg) < 40) {
                fail(`ERROR: ${theme} muted text is too close to the background (${colors.muted} on ${colors.background})`)
            }
            if (Math.abs(m - b) < 10) {
                fail(`ERROR: ${theme} muted text is indistinguishable from body text (${colors.muted} vs ${colors.body})`)
            }
        }
    })

    itWrap("layout Stack and Grid apply the spacing scale", "layout", "#row-stack", async (_selection: ElementHandle) => {
        const state = await page.evaluate(() => {
            const inner = (id: string) => getComputedStyle(document.getElementById(id)!.firstElementChild as HTMLElement)
            return {
                rowDirection: inner("row-stack").flexDirection,
                columnDirection: inner("column-stack").flexDirection,
                justify: inner("between-stack").justifyContent,
                startAlign: inner("column-start-stack").alignItems,
                fixedColumns: inner("fixed-grid").gridTemplateColumns.split(" ").length,
                // An auto-fill Grid's whole point is that its track count follows its width, so
                // measure it at two widths rather than asserting a number - at the suite's 400px
                // viewport (split into two theme columns) one track is the *correct* answer.
                tracksWide: (() => {
                    const host = document.getElementById("auto-grid") as HTMLElement
                    host.style.width = "900px"
                    const n = getComputedStyle(host.firstElementChild as HTMLElement).gridTemplateColumns.split(" ").length
                    host.style.width = "180px"
                    const narrow = getComputedStyle(host.firstElementChild as HTMLElement).gridTemplateColumns.split(" ").length
                    host.style.width = ""
                    return {wide: n, narrow}
                })()
            }
        })
        if (state.rowDirection != "row") {fail(`ERROR: expected a row, got ${state.rowDirection}`)}
        if (state.columnDirection != "column") {fail(`ERROR: expected a column, got ${state.columnDirection}`)}
        if (state.justify != "space-between") {fail(`ERROR: justify="between" should be space-between, got ${state.justify}`)}
        if (state.startAlign != "flex-start") {fail(`ERROR: align="start" should be flex-start, got ${state.startAlign}`)}
        if (state.fixedColumns != 3) {fail(`ERROR: columns={3} should produce 3 tracks, got ${state.fixedColumns}`)}
        if (!(state.tracksWide.wide > state.tracksWide.narrow)) {
            fail(`ERROR: an auto-fill Grid must add tracks as it widens, got ${JSON.stringify(state.tracksWide)}`)
        }
    })

    itWrap("layout gap scale is strictly increasing", "layout", "#row-stack", async (_selection: ElementHandle) => {
        // A scale whose steps are not ordered is worse than no scale: "lg" reading smaller than
        // "md" would make every consumer guess.
        const gaps = await page.evaluate(() => {
            const stacks = Array.from(document.querySelectorAll("#showcase-theme-light .vtd-stack"))
            // The gap demo renders one stack per scale step, each labelled with the step's name
            const found: Record<string, number> = {}
            for (const stack of stacks) {
                const label = stack.querySelector(".vtd-badge")?.textContent ?? ""
                if (["none", "xs", "sm", "md", "lg", "xl"].includes(label)) {
                    found[label] = parseFloat(getComputedStyle(stack as HTMLElement).gap) || 0
                }
            }
            return found
        })
        const order = ["none", "xs", "sm", "md", "lg", "xl"]
        const values = order.map(k => gaps[k])
        if (values.some(v => v === undefined)) {fail(`ERROR: expected a stack per scale step, got ${JSON.stringify(gaps)}`)}
        for (let i = 1; i < values.length; i++) {
            if (!(values[i] > values[i - 1])) {
                fail(`ERROR: gap scale must increase; "${order[i]}" (${values[i]}px) is not larger than "${order[i-1]}" (${values[i-1]}px)`)
            }
        }
    })

    itWrap("code block highlights without losing a character of the source", "code-block", "#code-tsx", async (_selection: ElementHandle) => {
        // The property that matters most is not the colours - it is that the rendered block is a
        // faithful copy of the input. A tokenizer that drops the gap between two matches looks
        // perfectly fine until someone copies the snippet and it does not compile.
        const state = await page.evaluate(() => {
            const scope = document.querySelector("#showcase-theme-light")!
            const block = (id: string) => scope.querySelector(`#${id} .vtd-code-block`) as HTMLElement
            const kinds = (id: string) => {
                const seen = new Set<string>()
                for (const span of block(id).querySelectorAll("span")) {
                    for (const cls of span.classList) {
                        if (cls.startsWith("vtd-code-block-")) {seen.add(cls.replace("vtd-code-block-", ""))}
                    }
                }
                return [...seen]
            }
            return {
                text: block("code-tsx").innerText,
                kinds: kinds("code-tsx"),
                plainKinds: kinds("code-plain"),
                // A multi-line comment straddles newlines, so tokens and lines do not line up -
                // regrouping for the number gutter must split those runs rather than drop them
                straddleLines: block("code-straddle").querySelectorAll(".vtd-code-block-line").length,
                straddleText: block("code-straddle").innerText,
                // Markup in the source must be shown, never rendered
                renderedMarkup: !!block("code-escaped").querySelector("script,b"),
                escapedText: block("code-escaped").innerText,
            }
        }) as {text: string, kinds: string[], plainKinds: string[], straddleLines: number, straddleText: string, renderedMarkup: boolean, escapedText: string}

        if (!state.text.includes(`import { Button, Stack } from "@velotype/velodesign"`)) {
            fail(`ERROR: CodeBlock dropped source text, got: ${state.text.slice(0, 120)}`)
        }
        if (!state.text.includes("        <Button type=\"text\">Cancel</Button>")) {
            fail("ERROR: CodeBlock did not preserve leading indentation")
        }
        for (const kind of ["comment", "string", "keyword", "tag", "attr", "number", "punct"]) {
            if (!state.kinds.includes(kind)) {
                fail(`ERROR: tsx highlighting produced no ${kind} token (got ${state.kinds.join(",")})`)
            }
        }
        if (state.plainKinds.length > 0) {
            fail(`ERROR: language="plain" should highlight nothing, got ${state.plainKinds.join(",")}`)
        }
        if (state.straddleLines != 6) {
            fail(`ERROR: a 6-line sample numbered as ${state.straddleLines} lines`)
        }
        if (!state.straddleText.includes("three source lines")) {
            fail("ERROR: the middle of a multi-line comment was dropped when numbering lines")
        }
        if (state.renderedMarkup || !state.escapedText.includes("<script>")) {
            fail(`ERROR: markup in the source was rendered instead of shown: ${state.escapedText}`)
        }
    })

    itWrap("code block does not treat prose between JSX tags as code", "code-block", "#code-jsx-text", async (_selection: ElementHandle) => {
        // Three bugs met here, and each looked like the other two. The words `of`, `set` and `as`
        // in a sentence inside <Paragraph> were coloured as keywords because they are also
        // TypeScript keywords. `getComponent<Command>` was counted as an opening tag, inflating
        // the JSX depth so every keyword *after* it became prose. And the `=>` in an attribute
        // ended its tag early, after which the real `/>` no longer closed the element - same
        // outcome, different cause.
        const state = await page.evaluate(() => {
            const scope = document.querySelector("#showcase-theme-light")!
            const pre = scope.querySelector("#code-jsx-text .vtd-code-block") as HTMLElement
            const kinds = (selector: string) =>
                [...pre.querySelectorAll(selector)].map(e => (e as HTMLElement).innerText)
            return {
                keywords: kinds(".vtd-code-block-keyword"),
                tags: kinds(".vtd-code-block-tag"),
                strings: kinds(".vtd-code-block-string"),
                text: pre.innerText,
            }
        }) as {keywords: string[], tags: string[], strings: string[], text: string}

        // Prose words must not be keywords, however keyword-shaped they are
        for (const word of ["of", "set", "as"]) {
            if (state.keywords.includes(word)) {
                fail(`ERROR: the prose word "${word}" was highlighted as a keyword`)
            }
        }
        // ...and real statements still must be
        for (const word of ["const", "return"]) {
            if (!state.keywords.includes(word)) {
                fail(`ERROR: the statement keyword "${word}" lost its highlighting (got ${state.keywords.join(",")})`)
            }
        }
        // A generic argument is not a tag, but every real tag is - open and close alike
        if (state.tags.includes("Command") && state.tags.filter(t => t == "Command").length > 1) {
            fail(`ERROR: the generic argument was counted as a tag: ${state.tags.join(",")}`)
        }
        for (const tag of ["div", "Paragraph", "Button"]) {
            if (state.tags.filter(t => t == tag).length != 2) {
                fail(`ERROR: <${tag}> should appear twice as a tag (open and close), got ${state.tags.join(",")}`)
            }
        }
        // A lone apostrophe in prose must not open a string
        if (state.strings.length > 0) {
            fail(`ERROR: prose was highlighted as a string: ${state.strings.join(" | ")}`)
        }
        if (!state.text.includes("package's line height")) {
            fail("ERROR: the sample text did not survive tokenizing")
        }
    })

    itWrap("code block token colours stay distinct in both themes", "code-block", "#code-tsx", async (_selection: ElementHandle) => {
        // Token colours come from the theme ramps, which invert between themes - a step that
        // reads well on one background can collapse into it on the other.
        for (const theme of ["light", "dark"]) {
            const colors = await page.evaluate(`(() => {
                const scope = document.querySelector('#showcase-theme-${theme}')
                const out = {}
                for (const kind of ["comment","string","keyword","tag","attr","number","punct"]) {
                    const el = scope.querySelector('.vtd-code-block-' + kind)
                    out[kind] = el ? getComputedStyle(el).color : null
                }
                return out
            })()`) as Record<string, string | null>
            const missing = Object.entries(colors).filter(([, v]) => v == null).map(([k]) => k)
            if (missing.length > 0) {
                fail(`ERROR: ${theme} is missing token kinds: ${missing.join(",")}`)
            }
            const distinct = new Set(Object.values(colors)).size
            if (distinct < 5) {
                fail(`ERROR: ${theme} renders only ${distinct} distinct token colours: ${JSON.stringify(colors)}`)
            }
        }
    })

    itWrap("table column widths bind, and only then", "table", "#default-table", async (_selection: ElementHandle) => {
        // A width is only a hint under the browser's default auto layout - a wide cell still wins,
        // which is exactly the bug this attr exists to fix. It has to switch the table to fixed
        // layout to bind, and must not do that to a table that declared no widths.
        const state = await page.evaluate(() => {
            const scope = document.querySelector("#showcase-theme-light")!
            const table = (id: string) => scope.querySelector(`#${id} table`) as HTMLTableElement
            const sized = table("sized-table")
            const headers = [...sized.querySelectorAll("th")] as HTMLElement[]
            return {
                plainLayout: getComputedStyle(table("default-table")).tableLayout,
                sizedLayout: getComputedStyle(sized).tableLayout,
                plainHasColgroup: !!table("default-table").querySelector("colgroup"),
                cols: [...sized.querySelectorAll("col")].map(c => (c as HTMLElement).style.width),
                tableWidth: sized.getBoundingClientRect().width,
                headerWidths: headers.map(h => h.getBoundingClientRect().width),
            }
        }) as {plainLayout: string, sizedLayout: string, plainHasColgroup: boolean, cols: string[], tableWidth: number, headerWidths: number[]}

        if (state.sizedLayout != "fixed") {
            fail(`ERROR: a table with declared widths must use fixed layout, got ${state.sizedLayout}`)
        }
        if (state.plainLayout == "fixed" || state.plainHasColgroup) {
            fail("ERROR: a table that declares no widths must be left on auto layout with no colgroup")
        }
        if (state.cols.join(",") != "50%,90px,") {
            fail(`ERROR: colgroup widths are ${JSON.stringify(state.cols)}, want ["50%","90px",""]`)
        }
        // The percentage column must actually take its share, and the px column its pixels -
        // a column whose content is far wider must not steal the space
        const half = state.tableWidth / 2
        if (Math.abs(state.headerWidths[0] - half) > 4) {
            fail(`ERROR: the 50% column measured ${state.headerWidths[0]}px of a ${state.tableWidth}px table`)
        }
        if (Math.abs(state.headerWidths[1] - 90) > 4) {
            fail(`ERROR: the 90px column measured ${state.headerWidths[1]}px`)
        }
    })

    itWrap("Calendar moves its own selection, and refuses days outside min/max", "calendar", "#default-calendar", async (_selection: ElementHandle) => {
        // Driven through page.evaluate rather than held handles - see the checklist note in CLAUDE.md.
        const pick = (root: string, day: number) => `(() => {
            const scope = document.querySelector('#showcase-theme-light ${root}')
            const cell = [...scope.querySelectorAll('.vtd-calendar-day:not(.vtd-calendar-day-outside)')].find(b => b.textContent === '${day}')
            cell.click()
            return [...scope.querySelectorAll('.vtd-calendar-day-selected')].map(b => b.textContent + ':' + b.getAttribute('aria-selected'))
        })()`
        assertEquals(await page.evaluate(pick("#default-calendar", 20)), ["20:true"])
        assertEquals(await page.evaluate(pick("#default-calendar", 22)), ["22:true"])
        assertEquals(await page.evaluate("globalThis.__picked"), [new Date(2026, 0, 20).toDateString(), new Date(2026, 0, 22).toDateString()])
        // The 9th is before min and the 21st after max (whose time of day doesn't matter): the
        // selection stays on the 15th. The 20th, max's own day, can be picked.
        assertEquals(await page.evaluate(pick("#bounded-calendar", 9)), ["15:true"])
        assertEquals(await page.evaluate(pick("#bounded-calendar", 21)), ["15:true"])
        assertEquals(await page.evaluate(pick("#bounded-calendar", 20)), ["20:true"])
        const disabled = await page.evaluate(`[...document.querySelectorAll('#showcase-theme-light #bounded-calendar .vtd-calendar-day[aria-disabled="true"]:not(.vtd-calendar-day-outside)')].length`)
        assertEquals(disabled, 31 - 11)
    })

    // Within the month a key moves only the roving tabindex: two attributes, no rebuilt grid. Past it
    // the month is rebuilt, every new day is pushed in and the old month leaves beside it - on each
    // of three steps, not just the first.
    itWrap("Calendar moves focus within a month without rebuilding, and slides a new month in", "calendar", "#default-calendar", async (_selection: ElementHandle) => {
        const result = await page.evaluate(`(() => {
            const grid = document.querySelector('#showcase-theme-light #default-calendar .vtd-calendar-grid')
            grid.querySelector('.vtd-calendar-day[tabindex="0"]').focus()
            const key = (k) => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key: k, bubbles: true}))
            const observer = new MutationObserver(() => {})
            observer.observe(grid, {childList: true, subtree: true, attributes: true, characterData: true})
            const rounds = []
            for (let i = 0; i < 3; i++) {
                key('ArrowRight')
                key('ArrowLeft')
                const records = observer.takeRecords()
                rounds.push({
                    nodes: records.reduce((n, r) => n + r.addedNodes.length + r.removedNodes.length, 0),
                    attributes: [...new Set(records.map(r => r.attributeName))],
                    stops: grid.querySelectorAll('[tabindex="0"]').length,
                    focused: document.activeElement.getAttribute('tabindex')
                })
            }
            const sliding = []
            for (let i = 0; i < 3; i++) {
                key('PageDown')
                const cells = [...grid.querySelectorAll('.vtd-calendar-day')]
                sliding.push(cells.filter(c => c.getAnimations().some(a => a.id === 'vtd-push-in')).length === cells.length && grid.parentElement.querySelectorAll(':scope > [data-vtd-leaving]').length === 1)
            }
            observer.disconnect()
            return {rounds, sliding}
        })()`) as {rounds: unknown[], sliding: boolean[]}
        for (const round of result.rounds) {assertEquals(round, {nodes: 0, attributes: ["tabindex"], stops: 1, focused: "0"})}
        assertEquals(result.sliding, [true, true, true])
    })

    itWrap("CalendarRange moves focus within a month without rebuilding, and slides a new month in", "calendar-range", "#default-calendar-range", async (_selection: ElementHandle) => {
        const result = await page.evaluate(`(() => {
            const grid = document.querySelector('#showcase-theme-light #default-calendar-range .vtd-calendar-grid')
            grid.querySelector('.vtd-calendar-day[tabindex="0"]').focus()
            const key = (k) => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key: k, bubbles: true}))
            const observer = new MutationObserver(() => {})
            observer.observe(grid, {childList: true, subtree: true, attributes: true, characterData: true})
            const rounds = []
            for (let i = 0; i < 3; i++) {
                key('ArrowRight')
                key('ArrowLeft')
                const records = observer.takeRecords()
                rounds.push({
                    nodes: records.reduce((n, r) => n + r.addedNodes.length + r.removedNodes.length, 0),
                    attributes: [...new Set(records.map(r => r.attributeName))],
                    stops: grid.querySelectorAll('[tabindex="0"]').length,
                    focused: document.activeElement.getAttribute('tabindex')
                })
            }
            const sliding = []
            for (let i = 0; i < 3; i++) {
                key('PageDown')
                const cells = [...grid.querySelectorAll('.vtd-calendar-day')]
                sliding.push(cells.filter(c => c.getAnimations().some(a => a.id === 'vtd-push-in')).length === cells.length && grid.parentElement.querySelectorAll(':scope > [data-vtd-leaving]').length === 1)
            }
            observer.disconnect()
            return {rounds, sliding}
        })()`) as {rounds: unknown[], sliding: boolean[]}
        for (const round of result.rounds) {assertEquals(round, {nodes: 0, attributes: ["tabindex"], stops: 1, focused: "0"})}
        assertEquals(result.sliding, [true, true, true])
    })

    itWrap("Tooltip whenDisabled explains a disabled control, and only while it is disabled", "tooltip", ".disabled-why", async (_selection: ElementHandle) => {
        // Transitions never advance in this suite, so they are switched off to read the end state
        const state = await page.evaluate(`(() => {
            const style = document.createElement('style')
            style.textContent = '*,*::before,*::after{transition:none !important}'
            document.head.append(style)
            const scope = document.querySelector('#showcase-theme-light')
            const disabled = scope.querySelector('.disabled-why')
            const enabled = scope.querySelector('.enabled-why')
            const bubble = disabled.querySelector('.vtd-tooltip')
            const hiddenBefore = getComputedStyle(bubble).visibility
            let heard = 0
            disabled.parentElement.addEventListener('click', () => heard++)
            disabled.click()
            enabled.querySelector('button').click()
            disabled.focus()
            return {
                hiddenBefore,
                shownOnFocus: getComputedStyle(bubble).visibility,
                tabindex: disabled.getAttribute('tabindex'),
                describedBy: disabled.querySelector('button').getAttribute('aria-describedby') === bubble.id,
                buttonPointer: getComputedStyle(disabled.querySelector('button')).pointerEvents,
                enabledBubble: getComputedStyle(enabled.querySelector('.vtd-tooltip')).display,
                enabledPointer: getComputedStyle(enabled.querySelector('button')).pointerEvents,
                heard
            }
        })()`)
        assertEquals(state, {hiddenBefore: "hidden", shownOnFocus: "visible", tabindex: "-1", describedBy: true, buttonPointer: "none",
            enabledBubble: "none", enabledPointer: "auto", heard: 1})
    })

    itWrap("Tooltip keeps its bubble in view: slid in from the page's edge, flipped below a clipping box's top", "tooltip", ".edge-left", async (_selection: ElementHandle) => {
        await page.evaluate(`(() => {
            const style = document.createElement('style')
            style.textContent = '*,*::before,*::after{transition:none !important}'
            document.head.append(style)
        })()`)
        // A pointer arriving: what the bubble is measured on (the CSS :hover only makes it visible)
        const enter = (selector: string) => page.evaluate(`document.querySelector('#showcase-theme-light ${selector}').dispatchEvent(new MouseEvent('mouseenter'))`)
        // Twice over, with the other one between: fitting again starts from the placement asked for
        await enter(".edge-left")
        await enter(".clip-left")
        await enter(".edge-left")
        const edge = await page.evaluate(`(() => {
            const bubble = document.querySelector('#showcase-theme-light .edge-left .vtd-tooltip').getBoundingClientRect()
            return {left: bubble.left >= 8 - 0.5, right: bubble.right <= innerWidth - 8 + 0.5, above: bubble.bottom <= document.querySelector('#showcase-theme-light .edge-left button').getBoundingClientRect().top}
        })()`)
        assertEquals(edge, {left: true, right: true, above: true})
        await enter(".clip-left")
        const clipped = await page.evaluate(`(() => {
            const scope = document.querySelector('#showcase-theme-light')
            const box = scope.querySelector('.clip-box').getBoundingClientRect()
            const bubble = scope.querySelector('.clip-left .vtd-tooltip')
            const rect = bubble.getBoundingClientRect()
            return {flipped: bubble.classList.contains('vtd-tooltip-bottom'), inside: rect.left >= box.left + 8 - 0.5 && rect.right <= box.right - 8 + 0.5 && rect.top >= box.top}
        })()`)
        assertEquals(clipped, {flipped: true, inside: true})
    })

    // Floating parts keep themselves in view (core/placement.ts). Each test pins a component
    // against an edge of the window - fixed, so where it sits doesn't depend on the gallery's
    // layout - opens it, and reads where its part landed. `inView` allows the 8px edge margin.
    const IN_VIEW = `(r => r.width > 0 && r.left >= 7.5 && r.right <= innerWidth - 7.5 && r.top >= 7.5 && r.bottom <= innerHeight - 7.5)`

    itWrap("popover at the window's right edge opens its bubble in view", "popover", "#default-popover", async (_selection: ElementHandle) => {
        const state = await page.evaluate(`(() => {
            const wrapper = document.querySelector('#showcase-theme-light #default-popover')
            wrapper.style.cssText += ';position:fixed;right:0;top:40px'
            wrapper.querySelector('.vtd-popover-trigger').click()
            const bubble = wrapper.querySelector('.vtd-popover-content')
            return {open: bubble.classList.contains('vtd-popover-open'), inView: ${IN_VIEW}(bubble.getBoundingClientRect())}
        })()`)
        assertEquals(state, {open: true, inView: true})
    })

    itWrap("menu at the window's right edge opens its list and a submenu in view", "menu", "#nested-menu", async (_selection: ElementHandle) => {
        const state = await page.evaluate(`(async () => {
            const menu = document.querySelector('#showcase-theme-light #nested-menu')
            menu.style.cssText += ';position:fixed;right:0;top:8px'
            menu.open = true
            // A details element says it opened on the next task
            await new Promise(r => setTimeout(r, 50))
            const list = menu.querySelector('.vtd-menu-list')
            const parent = menu.querySelector('.vtd-menu-entry-parent')
            parent.querySelector('.vtd-menu-item-parent').click()
            const sublist = parent.querySelector(':scope > .vtd-menu-sublist')
            return {list: ${IN_VIEW}(list.getBoundingClientRect()), flipped: sublist.classList.contains('vtd-menu-sublist-flipped'),
                submenuRight: sublist.getBoundingClientRect().right <= innerWidth - 7.5}
        })()`)
        assertEquals(state, {list: true, flipped: true, submenuRight: true})
    })

    itWrap("context menu opened at the window's corner opens in view", "context-menu", "#default-context-menu", async (_selection: ElementHandle) => {
        const state = await page.evaluate(`(() => {
            const wrapper = document.querySelector('#showcase-theme-light #default-context-menu .vtd-context-menu-wrapper')
            wrapper.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: innerWidth - 4, clientY: innerHeight - 4}))
            const menu = wrapper.querySelector('.vtd-context-menu')
            return {open: menu.classList.contains('vtd-context-menu-open'), inView: ${IN_VIEW}(menu.getBoundingClientRect())}
        })()`)
        assertEquals(state, {open: true, inView: true})
    })

    itWrap("select menu at the window's bottom opens its list above, in view", "select-menu", "#default-select-menu", async (_selection: ElementHandle) => {
        const state = await page.evaluate(`(() => {
            const root = document.querySelector('#showcase-theme-light #default-select-menu')
            root.style.cssText += ';position:fixed;left:0;bottom:8px'
            root.querySelector('.vtd-select-menu-trigger').click()
            const panel = root.querySelector('.vtd-select-menu-panel')
            return {above: panel.classList.contains('vtd-select-menu-panel-above'), inView: ${IN_VIEW}(panel.getBoundingClientRect())}
        })()`)
        assertEquals(state, {above: true, inView: true})
    })

    itWrap("combobox at the window's bottom opens its list above, in view", "combobox", "#default-combobox", async (_selection: ElementHandle) => {
        const state = await page.evaluate(`(() => {
            const box = document.querySelector('#showcase-theme-light #default-combobox')
            box.style.cssText += ';position:fixed;left:0;bottom:8px'
            box.querySelector('input').focus()
            const panel = box.querySelector('.vtd-combobox-panel')
            return {open: panel.classList.contains('vtd-combobox-panel-open'), above: panel.classList.contains('vtd-combobox-panel-above'), inView: ${IN_VIEW}(panel.getBoundingClientRect())}
        })()`)
        assertEquals(state, {open: true, above: true, inView: true})
    })

    // keepPlaced runs on every frame of a scroll or a resize while a part is open, so each frame
    // has to be cheap: every read of layout first and every write after, so the browser lays out
    // once (a read after a write forces a layout on the spot - "layout thrashing"), and no write
    // at all when nothing moved. The page records each layout read and each real change, in order,
    // per frame. `layouts` is how many times a frame's reads came after one of its writes.
    itWrap("keepPlaced reads before it writes, once a frame, and writes nothing when nothing moved", "popover", "#default-popover", async (_selection: ElementHandle) => {
        const result = await page.evaluate(`(() => {
            // The test hands out the frames: what keepPlaced asks requestAnimationFrame for waits in a
            // queue, and frame() runs it. This tab's own frames come slowly or not at all under load,
            // and eleven of them over a page of 3,000 rows ran past evaluate's deadline. The reads and
            // writes, and the layouts they cost, are still the page's own.
            const queued = new Map()
            let nextId = 0
            globalThis.requestAnimationFrame = (callback) => { queued.set(++nextId, callback); return nextId }
            globalThis.cancelAnimationFrame = (id) => { queued.delete(id) }
            const frame = () => {
                const run = [...queued.values()]
                queued.clear()
                for (const callback of run) {callback(performance.now())}
            }
            const wrapper = document.querySelector('#showcase-theme-light #default-popover')
            // At the bottom right: the bubble has to flip above and slide left, the case that does the most
            wrapper.style.cssText += ';position:fixed;right:0;bottom:8px'
            // Plenty of page to lay out, the way a real one has
            const filler = document.createElement('div')
            for (let i = 0; i < 3000; i++) {const d = document.createElement('div'); d.textContent = 'row ' + i; filler.append(d)}
            document.body.append(filler)
            wrapper.querySelector('.vtd-popover-trigger').click()
            frame()
            const log = []
            const read = (proto, name) => {
                const f = proto[name]
                proto[name] = function (...a) { log.push('R'); return f.apply(this, a) }
            }
            read(Element.prototype, 'getBoundingClientRect')
            const gcs = globalThis.getComputedStyle
            globalThis.getComputedStyle = function (...a) { log.push('R'); return gcs.apply(this, a) }
            for (const name of ['offsetHeight', 'offsetWidth', 'scrollHeight', 'scrollWidth']) {
                const d = Object.getOwnPropertyDescriptor(HTMLElement.prototype, name) ?? Object.getOwnPropertyDescriptor(Element.prototype, name)
                Object.defineProperty(HTMLElement.prototype, name, {configurable: true, get() { log.push('R'); return d.get.call(this) }})
            }
            // A write counts only when it changes something
            const sp = CSSStyleDeclaration.prototype.setProperty
            CSSStyleDeclaration.prototype.setProperty = function (n, v, pr) { if (this.getPropertyValue(n) !== String(v)) {log.push('W')} return sp.call(this, n, v, pr) }
            const rp = CSSStyleDeclaration.prototype.removeProperty
            CSSStyleDeclaration.prototype.removeProperty = function (n) { if (this.getPropertyValue(n) !== '') {log.push('W')} return rp.call(this, n) }
            for (const name of ['top', 'left']) {
                const d = Object.getOwnPropertyDescriptor(CSSStyleDeclaration.prototype, name)
                Object.defineProperty(CSSStyleDeclaration.prototype, name, {configurable: true, get() { return d.get.call(this) }, set(v) { if (d.get.call(this) !== v) {log.push('W')} d.set.call(this, v) }})
            }
            const add = DOMTokenList.prototype.add, remove = DOMTokenList.prototype.remove, toggle = DOMTokenList.prototype.toggle
            DOMTokenList.prototype.add = function (...t) { if (t.some(x => !this.contains(x))) {log.push('W')} return add.apply(this, t) }
            DOMTokenList.prototype.remove = function (...t) { if (t.some(x => this.contains(x))) {log.push('W')} return remove.apply(this, t) }
            DOMTokenList.prototype.toggle = function (t, force) { if ((force ?? !this.contains(t)) !== this.contains(t)) {log.push('W')} return toggle.call(this, t, force) }
            const cn = Object.getOwnPropertyDescriptor(Element.prototype, 'className')
            Object.defineProperty(Element.prototype, 'className', {configurable: true, get() { return cn.get.call(this) }, set(v) { if (cn.get.call(this) !== v) {log.push('W')} cn.set.call(this, v) }})
            /** One frame of keepPlaced, after a scroll - its reads and writes in order */
            const oneFrame = (move) => {
                move()
                log.length = 0
                document.dispatchEvent(new Event('scroll'))
                frame()
                const pattern = log.join('')
                return {pattern, layouts: (pattern.match(/W+R/g) ?? []).length, writes: (pattern.match(/W/g) ?? []).length}
            }
            const still = []
            for (let i = 0; i < 5; i++) {still.push(oneFrame(() => {}))}
            // Moving each frame, as a resize does
            const moving = []
            for (let i = 0; i < 5; i++) {moving.push(oneFrame(() => { wrapper.style.bottom = (8 + i * 3) + 'px' }))}
            const bubble = wrapper.querySelector('.vtd-popover-content').getBoundingClientRect()
            return {
                stillWrites: still.map(f => f.writes),
                stillLayouts: still.map(f => f.layouts),
                movingLayouts: moving.map(f => f.layouts),
                inView: bubble.top >= 7.5 && bubble.right <= innerWidth - 7.5,
                timing: JSON.stringify({still: still.map(f => f.pattern), moving: moving.map(f => f.pattern)})
            }
        })()`) as {stillWrites: number[], stillLayouts: number[], movingLayouts: number[], inView: boolean, timing: string}
        const {timing: _timing, ...shape} = result
        assertEquals(shape, {stillWrites: [0, 0, 0, 0, 0], stillLayouts: [0, 0, 0, 0, 0], movingLayouts: [0, 0, 0, 0, 0], inView: true})
    })

    itWrap("Calendar marks a day with its label, and the mark doesn't make it pickable", "calendar", "#marked-calendar", async (_selection: ElementHandle) => {
        const result = await page.evaluate(() => {
            const cell = document.querySelector("#marked-calendar .vtd-calendar-day[data-date=\"2026-01-20\"]") as HTMLButtonElement
            const plain = document.querySelector("#marked-calendar .vtd-calendar-day[data-date=\"2026-01-21\"]") as HTMLButtonElement
            return {
                marked: cell.classList.contains("vtd-calendar-day-marked"), title: cell.title, label: cell.getAttribute("aria-label"),
                disabled: cell.getAttribute("aria-disabled"), plainMarked: plain.classList.contains("vtd-calendar-day-marked"), plainTitle: plain.title
            }
        })
        assertEquals(result.marked, true)
        assertEquals(result.title, "The party")
        assertEquals(result.label?.endsWith(", The party"), true)
        assertEquals(result.disabled, "true")
        assertEquals([result.plainMarked, result.plainTitle], [false, ""])
    })

    itWrap("Calendar says why its paging stops, on the button that stopped", "calendar", "#weeks-calendar", async (_selection: ElementHandle) => {
        const state = await page.evaluate(`(() => {
            const header = document.querySelector('#showcase-theme-light #weeks-calendar .vtd-calendar-header')
            const [prev, next] = header.querySelectorAll('.vtd-tooltip-when-disabled')
            return {
                prevDisabled: prev.querySelector('button').disabled,
                prevHint: prev.querySelector('.vtd-tooltip').textContent,
                nextDisabled: next.querySelector('button').disabled,
                nextHint: next.querySelector('.vtd-tooltip').textContent
            }
        })()`)
        assertEquals(state, {prevDisabled: true, prevHint: "Nothing before this week", nextDisabled: false, nextHint: "Eight weeks ahead at most"})
    })

    itWrap("Calendar with values picks several days, and takes a selection from outside", "calendar", "#multiple-calendar", async (_selection: ElementHandle) => {
        const click = (day: number) => `(() => {
            const scope = document.querySelector('#showcase-theme-light #multiple-calendar')
            ;[...scope.querySelectorAll('.vtd-calendar-day:not(.vtd-calendar-day-outside)')].find(b => b.textContent === '${day}').click()
            return [...scope.querySelectorAll('.vtd-calendar-day-selected')].map(b => b.textContent)
        })()`
        assertEquals(await page.evaluate(`document.querySelector('#showcase-theme-light #multiple-calendar .vtd-calendar-grid').getAttribute('aria-multiselectable')`), "true")
        // The 15th and 16th start picked; the 20th joins them, the 15th leaves, the 10th joins.
        assertEquals(await page.evaluate(click(20)), ["15", "16", "20"])
        assertEquals(await page.evaluate(click(15)), ["16", "20"])
        assertEquals(await page.evaluate(click(10)), ["10", "16", "20"])
        assertEquals(await page.evaluate("globalThis.__days"), ["10", "16", "20"])
        // setDates from outside clears the cells without moving the month.
        const cleared = await page.evaluate(`(() => {
            document.querySelector('#showcase-theme-light #multiple-clear').click()
            const scope = document.querySelector('#showcase-theme-light #multiple-calendar')
            return {selected: scope.querySelectorAll('.vtd-calendar-day-selected').length, title: scope.querySelector('.vtd-calendar-title').textContent}
        })()`)
        assertEquals(cleared, {selected: 0, title: new Date(2026, 0, 1).toLocaleDateString(undefined, {month: "long", year: "numeric"})})
    })

    itWrap("dates are written in the page's language, and in the browser's where the page names no valid one", "calendar", "#multiple-calendar", async (_selection: ElementHandle) => {
        const titles = await page.evaluate(`(() => {
            const scope = document.querySelector('#showcase-theme-light #multiple-calendar')
            const next = [...scope.querySelectorAll('.vtd-calendar-header button')].at(-1)
            return ["es", "not_a_language", ""].map(lang => {
                document.documentElement.lang = lang
                next.click()
                return scope.querySelector('.vtd-calendar-title').textContent
            })
        })()`)
        const title = (month: number, locale?: string) => new Date(2026, month, 1).toLocaleDateString(locale, {month: "long", year: "numeric"})
        assertEquals(titles, [title(1, "es"), title(2), title(3)])
    })

    itWrap("Calendar with weeks starts on today's week and pages within min/max", "calendar", "#weeks-calendar", async (_selection: ElementHandle) => {
        // Relative to today, so where things sit is computed in the page, the same way
        const read = `(() => {
            const scope = document.querySelector('#showcase-theme-light #weeks-calendar')
            const cells = [...scope.querySelectorAll('.vtd-calendar-day')]
            const [prev, next] = scope.querySelectorAll('.vtd-calendar-header button')
            const iso = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
            const t = new Date()
            const sunday = n => iso(new Date(t.getFullYear(), t.getMonth(), t.getDate() - t.getDay() + n))
            return {cells: cells.length, outside: scope.querySelectorAll('.vtd-calendar-day-outside').length,
                first: cells[0].dataset.date, expected: [sunday(0), sunday(28), sunday(56)],
                todayRow: cells.findIndex(c => c.classList.contains('vtd-calendar-day-today')) < 7,
                monthLabels: scope.querySelectorAll('.vtd-calendar-day-month').length,
                prev: prev.disabled, next: next.disabled, prevLabel: prev.getAttribute('aria-label')}
        })()`
        const nextPage = `document.querySelectorAll('#showcase-theme-light #weeks-calendar .vtd-calendar-header button')[1].click()`
        const first = await page.evaluate(read) as {cells: number, outside: number, first: string, expected: string[], todayRow: boolean, monthLabels: number, prev: boolean, next: boolean, prevLabel: string}
        // Four weeks, none "outside": the first is the week today is in, and the first day names its month
        assertEquals([first.cells, first.outside, first.first, first.todayRow, first.prev, first.next, first.prevLabel],
            [28, 0, first.expected[0], true, true, false, "Earlier weeks"])
        if (first.monthLabels < 1) {fail("ERROR: no day says which month it is in")}
        await page.evaluate(nextPage)
        const second = await page.evaluate(read) as typeof first
        assertEquals([second.first, second.prev, second.next], [first.expected[1], false, false])
        // The third page holds max (today + 56 days), so there's nothing later to page to
        await page.evaluate(nextPage)
        const third = await page.evaluate(read) as typeof first
        assertEquals([third.first, third.next], [first.expected[2], true])
        // A picked day five weeks out opens on its page, the second
        const later = await page.evaluate(`(() => {
            const scope = document.querySelector('#showcase-theme-light #weeks-later-calendar')
            const t = new Date()
            const d = new Date(t.getFullYear(), t.getMonth(), t.getDate() - t.getDay() + 28)
            return {first: scope.querySelector('.vtd-calendar-day').dataset.date, expected: d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'),
                selected: scope.querySelectorAll('.vtd-calendar-day-selected').length}
        })()`) as {first: string, expected: string, selected: number}
        assertEquals([later.first, later.selected], [later.expected, 1])
    })

    itWrap("EventCalendar with weeks shows today's week first and pages ahead", "event-calendar", "#weeks-event-calendar", async (_selection: ElementHandle) => {
        const read = `(() => {
            // The month on screen - the one leaving stays beside it while it goes, which in this suite is for good
            const scope = document.querySelector('#showcase-theme-light #weeks-event-calendar .vtd-event-calendar-month:not(.vtd-event-calendar-leaving)')
            return {days: scope.querySelectorAll('.vtd-event-calendar-day').length,
                outside: scope.querySelectorAll('.vtd-event-calendar-day-outside').length,
                todayFirstRow: [...scope.querySelectorAll('.vtd-event-calendar-day')].findIndex(c => c.classList.contains('vtd-event-calendar-day-today')) < 7,
                events: [...scope.querySelectorAll('.vtd-event-calendar-grid .vtd-event-calendar-event')].map(e => e.textContent)}
        })()`
        assertEquals(await page.evaluate(read), {days: 28, outside: 0, todayFirstRow: true, events: ["Today's"]})
        await page.evaluate(`document.querySelectorAll('#showcase-theme-light #weeks-event-calendar .vtd-event-calendar-header button')[1].click()`)
        const after = await page.evaluate(read) as {days: number, events: string[]}
        assertEquals([after.days, after.events], [28, ["Next page's"]])
    })

    itWrap("EventCalendar lays out a month, folds a busy day, and changes month without touching the header", "event-calendar", "#default-event-calendar", async (_selection: ElementHandle) => {
        const state = await page.evaluate(`(() => {
            const scope = document.querySelector('#showcase-theme-light #default-event-calendar')
            const days = [...scope.querySelectorAll('.vtd-event-calendar-day')]
            const eighth = days.find(d => !d.classList.contains('vtd-event-calendar-day-outside') && d.querySelector('time').textContent === '8')
            const visible = el => el.checkVisibility()
            return {
                // January 2026 starts on a Thursday: four days of December lead the first week, and it runs to five weeks.
                cells: days.length,
                leading: days.slice(0, 4).every(d => d.classList.contains('vtd-event-calendar-day-outside')),
                // Earliest first, two shown, two folded behind "+2".
                order: [...eighth.querySelectorAll('.vtd-event-calendar-event')].map(e => e.textContent),
                shown: [...eighth.querySelectorAll('.vtd-event-calendar-event')].filter(visible).length,
                more: eighth.querySelector('.vtd-event-calendar-more').textContent,
                link: eighth.querySelector('a.vtd-event-calendar-event').getAttribute('href'),
            }
        })()`)
        assertEquals(state, {cells: 35, leading: true, order: ["9amBake sale", "11amCar wash", "12pmTeacher lunch", "3pmBook fair"], shown: 2, more: "+2", link: "#bake-sale"})

        // Unfolding is one class on that day, and clicking an event reports it.
        const unfolded = await page.evaluate(`(() => {
            const scope = document.querySelector('#showcase-theme-light #default-event-calendar')
            const observer = new MutationObserver(() => {})
            observer.observe(scope, {childList: true, subtree: true})
            scope.querySelector('.vtd-event-calendar-more').click()
            const added = observer.takeRecords().reduce((n, r) => n + r.addedNodes.length + r.removedNodes.length, 0)
            const day = scope.querySelector('.vtd-event-calendar-day-expanded')
            ;[...day.querySelectorAll('.vtd-event-calendar-event')][3].click()
            return {added, shown: [...day.querySelectorAll('.vtd-event-calendar-event')].filter(e => e.checkVisibility()).length, selected: globalThis.__selected}
        })()`)
        assertEquals(unfolded, {added: 0, shown: 4, selected: ["Book fair"]})

        // Next month: the title's text node is the same node, the header is untouched, and February has none of January's events.
        const moved = await page.evaluate(`(() => {
            const scope = document.querySelector('#showcase-theme-light #default-event-calendar')
            const header = scope.querySelector('.vtd-event-calendar-header')
            const text = scope.querySelector('.vtd-event-calendar-title').firstChild
            const observer = new MutationObserver(() => {})
            observer.observe(header, {childList: true, subtree: true})
            header.querySelectorAll('button')[1].click()
            const headerNodes = observer.takeRecords().reduce((n, r) => n + r.addedNodes.length + r.removedNodes.length, 0)
            return {headerNodes, same: scope.querySelector('.vtd-event-calendar-title').firstChild === text, title: text.nodeValue,
                events: scope.querySelectorAll('.vtd-event-calendar-month:not(.vtd-event-calendar-leaving) .vtd-event-calendar-grid .vtd-event-calendar-event').length, month: globalThis.__month}
        })()`)
        assertEquals(moved, {headerNodes: 0, same: true, title: new Date(2026, 1, 1).toLocaleDateString(undefined, {month: "long", year: "numeric"}),
            events: 0, month: new Date(2026, 1, 1).toDateString()})
    })

    // Like Calendar's: every new day is pushed in, in the grid and in the list, with one month leaving
    // beside it, and the weekday row stays - on each of three steps.
    itWrap("EventCalendar pushes each new month in, grid and list alike", "event-calendar", "#default-event-calendar", async (_selection: ElementHandle) => {
        const steps = await page.evaluate(`(() => {
            const scope = document.querySelector('#showcase-theme-light #default-event-calendar')
            const next = scope.querySelectorAll('.vtd-event-calendar-header button')[1]
            const out = []
            for (let i = 0; i < 3; i++) {
                next.click()
                const month = scope.querySelector('.vtd-event-calendar-month:not(.vtd-event-calendar-leaving)')
                const pushed = el => el.getAnimations().some(a => a.id === 'vtd-push-in')
                out.push({
                    days: [...month.querySelectorAll('.vtd-event-calendar-day')].every(pushed),
                    rows: [...month.querySelectorAll('.vtd-event-calendar-list-day, .vtd-event-calendar-empty')].every(pushed),
                    weekdaysStay: ![...month.querySelectorAll('.vtd-event-calendar-weekday')].some(pushed),
                    leaving: scope.querySelectorAll('.vtd-event-calendar-leaving').length
                })
            }
            return out
        })()`)
        assertEquals(steps, [1, 2, 3].map(() => ({days: true, rows: true, weekdaysStay: true, leaving: 1})))
    })

    itWrap("EventCalendar's list shows only the days with events, and a narrow auto calendar picks it", "event-calendar", "#list-event-calendar", async (_selection: ElementHandle) => {
        const state = await page.evaluate(`(() => {
            const shows = (id, part) => getComputedStyle(document.querySelector('#showcase-theme-light ' + id + ' ' + part)).display !== 'none'
            const list = document.querySelector('#showcase-theme-light #list-event-calendar')
            return {
                days: [...list.querySelectorAll('.vtd-event-calendar-list-day time')].map(t => t.getAttribute('datetime')),
                listShown: shows('#list-event-calendar', '.vtd-event-calendar-list'),
                listGrid: shows('#list-event-calendar', '.vtd-event-calendar-grid'),
                narrowList: shows('#narrow-event-calendar', '.vtd-event-calendar-list'),
                narrowGrid: shows('#narrow-event-calendar', '.vtd-event-calendar-grid'),
                // Weeks from Monday: January 2026's Thursday the 1st is the fourth cell.
                monday: [...document.querySelectorAll('#showcase-theme-light #monday-event-calendar .vtd-event-calendar-day')].findIndex(d => !d.classList.contains('vtd-event-calendar-day-outside')),
            }
        })()`)
        assertEquals(state, {days: ["2026-01-08", "2026-01-15", "2026-01-28", "2026-01-29"], listShown: true, listGrid: false, narrowList: true, narrowGrid: false, monday: 3})
        // A tentative event is drawn as an outline: its own class, and no fill.
        const tentative = await page.evaluate(`(() => {
            const e = [...document.querySelectorAll('#showcase-theme-light #list-event-calendar .vtd-event-calendar-event')].find(e => e.textContent === 'Meeting (option)')
            return {cls: e.classList.contains('vtd-event-calendar-event-tentative'), fill: getComputedStyle(e).backgroundColor, border: getComputedStyle(e).borderTopStyle}
        })()`)
        assertEquals(tentative, {cls: true, fill: "rgba(0, 0, 0, 0)", border: "dashed"})

        const set = await page.evaluate(`(() => {
            document.querySelector('#showcase-theme-light #settable-add').click()
            return [...document.querySelectorAll('#showcase-theme-light #settable-event-calendar .vtd-event-calendar-grid .vtd-event-calendar-event')].map(e => e.textContent)
        })()`)
        assertEquals(set, ["Added"])
    })

    itWrap("Collapse and Accordion render the same disclosure widget", "collapse", "#default-collapse", async (_selection: ElementHandle) => {
        // They share `disclosure-view.tsx` precisely so they cannot drift apart again. They had a
        // stylesheet each, five rules byte-identical between them, and had already diverged where
        // it showed: Accordion animated open over 200ms and Collapse snapped, so a consumer
        // choosing a component on the shape of its API silently chose an open/close behaviour too.
        const measure = (root: string) => `(() => {
            const scope = document.querySelector('#showcase-theme-light')
            const details = scope.querySelector('${root}')
            const content = details.querySelector('.vtd-disclosure-content')
            const header = details.querySelector('.vtd-disclosure-header')
            const chevron = details.querySelector('.vtd-disclosure-chevron')
            const cs = getComputedStyle(content), hs = getComputedStyle(header)
            const vs = getComputedStyle(chevron), ds = getComputedStyle(details)
            return {
                transition: cs.transitionProperty + '|' + cs.transitionDuration,
                display: cs.display,
                headerPadding: hs.padding,
                chevronSize: vs.width + 'x' + vs.height,
                border: ds.borderTopWidth + ' ' + ds.borderTopColor,
                radius: ds.borderTopLeftRadius
            }
        })()`
        const collapse = await page.evaluate(measure(".vtd-collapse")) as Record<string, string>
        await page.goto(`${baseUrl}/accordion`, {waitUntil: "load"})
        await page.waitForSelector(".vtd-accordion-item")
        const accordion = await page.evaluate(measure(".vtd-accordion-item")) as Record<string, string>

        for (const key of Object.keys(collapse)) {
            if (collapse[key] != accordion[key]) {
                fail(`ERROR: ${key} differs - Collapse "${collapse[key]}" vs Accordion "${accordion[key]}"`)
            }
        }
        // The shared open animation is the property that had actually drifted
        if (!collapse.transition.includes("grid-template-rows") || !collapse.transition.includes("0.3s")) {
            fail(`ERROR: the shared animated open is missing: ${collapse.transition}`)
        }

        // An open section must look open: the header takes a divider and a fill, or it reads as
        // the first line of the content rather than as its header
        const openState = await page.evaluate(() => {
            const scope = document.querySelector("#showcase-theme-light")!
            const details = scope.querySelector(".vtd-accordion-item") as HTMLDetailsElement
            const header = details.querySelector(".vtd-disclosure-header") as HTMLElement
            const inner = details.querySelector(".vtd-disclosure-content-inner") as HTMLElement
            const closed = {
                border: getComputedStyle(header).borderBottomColor,
                background: getComputedStyle(header).backgroundColor,
            }
            header.click()
            const open = {
                border: getComputedStyle(header).borderBottomColor,
                background: getComputedStyle(header).backgroundColor,
            }
            const padding = getComputedStyle(inner)
            return {closed, open, padding: [padding.paddingTop, padding.paddingRight, padding.paddingBottom, padding.paddingLeft]}
        }) as {closed: {border: string, background: string}, open: {border: string, background: string}, padding: string[]}

        if (openState.open.border == openState.closed.border) {
            fail(`ERROR: an open header shows no divider - border is ${openState.open.border} either way`)
        }
        if (openState.open.background == openState.closed.background) {
            fail(`ERROR: an open header shows no fill - background is ${openState.open.background} either way`)
        }
        // Equal padding all round: a zero top inset pushed the content against the header
        if (new Set(openState.padding).size != 1) {
            fail(`ERROR: content padding is uneven: ${openState.padding.join(" ")}`)
        }
    })

    // The fill is a span, and an inline span ignores width: without display:block the bar showed only
    // its track at every value. Transitions never advance here, so they are switched off to measure.
    itWrap("a progress bar's fill is as wide as its value", "progress", "#default-progress", async (_selection: ElementHandle) => {
        const ratio = await page.evaluate(() => {
            const style = document.createElement("style")
            style.textContent = "*,*::before,*::after{transition:none !important}"
            document.head.append(style)
            const track = document.querySelector("#showcase-theme-light #default-progress .vtd-progress") as HTMLElement
            const fill = track.querySelector(".vtd-progress-fill") as HTMLElement
            return fill.getBoundingClientRect().width / track.getBoundingClientRect().width
        })
        if (Math.abs(ratio - 0.4) > 0.02) {fail(`ERROR: a progress of 40 filled ${Math.round(ratio * 100)}% of its track`)}
    })

    itWrap("an open disclosure stops clipping once it has opened, and clips again as it closes", "collapse", "#default-collapse", async (_selection: ElementHandle) => {
        // Function form, which awaits the promise; each wait is short of Astral's deadline
        const state = await page.evaluate(async () => {
            const details = document.querySelector("#showcase-theme-light #default-collapse details") as HTMLDetailsElement
            const inner = details.querySelector(".vtd-disclosure-content-inner") as HTMLElement
            const read = () => ({opened: details.classList.contains("vtd-disclosure-opened"), overflow: getComputedStyle(inner).overflow})
            const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
            const out: Record<string, unknown> = {closed: read()}
            for (let i = 0; i < 3; i++) {
                ;(details.querySelector("summary") as HTMLElement).click()
                out[`opening${i}`] = read()
                await wait(500)
                out[`open${i}`] = read()
                ;(details.querySelector("summary") as HTMLElement).click()
                out[`closing${i}`] = read()
                await wait(500)
            }
            return out
        })
        const shut = {opened: false, overflow: "hidden"}
        const open = {opened: true, overflow: "visible"}
        assertEquals(state, {closed: shut, opening0: shut, open0: open, closing0: shut, opening1: shut, open1: open, closing1: shut, opening2: shut, open2: open, closing2: shut})
    })

    itWrap("a disclosure animates every toggle, not just the first", "collapse", "#default-collapse", async (_selection: ElementHandle) => {
        // The bug this guards: removing `open` stops the browser rendering that subtree, so the
        // close transition never gets a start time - it sits at playState "running", startTime
        // null, *forever* - which also pins the computed style at the open values. The first open
        // animated and every toggle after it snapped. Nothing caught it because every other test
        // here toggles a disclosure exactly once.
        //
        // What is asserted here is the frame-independent half of the contract: that the close is
        // intercepted, that it takes the transition's own time rather than happening instantly,
        // and that it works on every cycle rather than only the first. The *visual* half - that
        // intermediate heights are actually painted - cannot be asserted in this suite, where
        // transitions never progress at all (requestAnimationFrame does not tick, and computed
        // grid-template-rows stays at its start value); it was verified separately against a real
        // browser session, which measured 12-13 distinct heights on every open and close.
        const read = () => page.evaluate(() => {
            const details = document.querySelector("#showcase-theme-light .vtd-collapse") as HTMLDetailsElement
            const content = details.querySelector(".vtd-disclosure-content") as HTMLElement
            const animations = content.getAnimations()
            return {
                open: details.open,
                closing: details.classList.contains("vtd-disclosure-closing"),
                running: animations.length,
                unstarted: animations.filter(a => a.startTime == null).length,
            }
        })
        const click = () => page.evaluate(() => {
            const details = document.querySelector("#showcase-theme-light .vtd-collapse") as HTMLDetailsElement
            ;(details.querySelector(".vtd-disclosure-header") as HTMLElement).click()
        })

        const before = await read()
        if (before.open) {fail("ERROR: expected the collapse to start closed")}

        for (let cycle = 1; cycle <= 3; cycle++) {
            await click()
            await waitUntil(async () => (await read()).open, `open ${cycle} to take effect`)

            // Closing is intercepted: `open` is held set while the transition runs, which is the
            // whole fix - without it the subtree stops rendering and the transition never starts.
            const closeClickedAt = Date.now()
            await click()
            const during = await read()
            if (!during.open || !during.closing) {
                fail(`ERROR: close ${cycle} was not intercepted - open=${during.open} closing=${during.closing}`)
            }
            await waitUntil(async () => {
                const state = await read()
                return !state.open && !state.closing
            }, `close ${cycle} to settle`)
            const elapsed = Date.now() - closeClickedAt

            const closed = await read()
            if (closed.open) {fail(`ERROR: close ${cycle} left the section open`)}
            if (closed.unstarted > 0) {
                fail(`ERROR: close ${cycle} left ${closed.unstarted} transition(s) stuck with a null startTime`)
            }
            // The close must take the transition's own time rather than happening instantly.
            // Throttling can only stretch this, never shorten it.
            if (elapsed < 150) {
                fail(`ERROR: close ${cycle} completed in ${elapsed}ms - it closed instantly instead of animating`)
            }
        }
    })

    itWrap("an exclusive Accordion keeps one section open, and the displaced one animates", "accordion", "#exclusive-accordion", async (_selection: ElementHandle) => {
        // Exclusivity is ours rather than the native `<details name>` grouping: the browser closes
        // a grouped sibling itself, instantly and before any handler runs, so with `name` the
        // clicked section animated while the one it displaced snapped shut.
        const read = () => page.evaluate(() => {
            const group = document.querySelector("#showcase-theme-light #exclusive-accordion")!
            const items = [...group.querySelectorAll(".vtd-accordion-item")] as HTMLDetailsElement[]
            return {
                open: items.filter(d => d.open).length,
                closing: items.filter(d => d.classList.contains("vtd-disclosure-closing")).length,
                running: items.reduce((total, d) =>
                    total + (d.querySelector(".vtd-disclosure-content") as HTMLElement).getAnimations().length, 0),
                nativeNames: items.filter(d => d.hasAttribute("name")).length,
                firstOpen: items[0].open,
            }
        })
        const click = (index: number) => page.evaluate((i: number) => {
            const group = document.querySelector("#showcase-theme-light #exclusive-accordion")!
            const items = [...group.querySelectorAll(".vtd-accordion-item")]
            ;(items[i].querySelector(".vtd-disclosure-header") as HTMLElement).click()
        }, {args: [index]})

        if ((await read()).nativeNames != 0) {
            fail("ERROR: sections still use native <details name> grouping, which cannot animate its close")
        }

        await click(0)
        await waitUntil(async () => (await read()).firstOpen, "the first section to open")
        if ((await read()).open != 1) {fail("ERROR: expected exactly one open section")}

        // Opening a sibling must close the first one *through the animation*, not instantly
        await click(1)
        const mid = await read()
        if (!mid.firstOpen || mid.closing != 1) {
            fail(`ERROR: the displaced section should still be open and marked closing, got open=${mid.firstOpen} closing=${mid.closing}`)
        }
        await waitUntil(async () => {
            const state = await read()
            return !state.firstOpen && state.closing == 0
        }, "the displaced section to finish closing")

        const after = await read()
        if (after.open != 1) {fail(`ERROR: after the swap ${after.open} sections were open, expected 1`)}
        if (after.firstOpen) {fail("ERROR: the displaced section never closed")}
    })

    itWrap("table of contents renders indented in-page anchors", "table-of-contents", "#toc-nav", async (_selection: ElementHandle) => {
        // Scroll tracking itself is NOT asserted here. IntersectionObserver does not deliver in
        // this suite's reused tab, the same way requestAnimationFrame does not tick - verified by
        // loading the same page standalone at this suite's own 400x200 viewport, where the
        // highlight lands correctly. A scroll assertion here would either time out or, worse,
        // pass for the wrong reason: "no DOM work while scrolling" is trivially true when the
        // observer never fires. What is asserted here is everything that does not depend on it.
        const state = await page.evaluate(() => {
            const scope = document.querySelector("#showcase-theme-light")!
            const nav = scope.querySelector(".vtd-table-of-contents") as HTMLElement
            const links = [...scope.querySelectorAll(".vtd-table-of-contents-link")] as HTMLAnchorElement[]
            return {
                navRole: nav.tagName.toLowerCase(),
                navLabel: nav.getAttribute("aria-label"),
                header: (scope.querySelector(".vtd-table-of-contents-header") as HTMLElement | null)?.innerText.trim(),
                count: links.length,
                hrefs: links.map(l => l.getAttribute("href") ?? ""),
                indents: links.map(l => Math.round(parseFloat(getComputedStyle(l).paddingInlineStart))),
                targetsPresent: links.filter(l => !!document.getElementById((l.getAttribute("href") ?? "#").slice(1))).length,
            }
        }) as {navRole: string, navLabel: string | null, header?: string, count: number, hrefs: string[], indents: number[], targetsPresent: number}

        if (state.navRole != "nav") {fail(`ERROR: expected a <nav> landmark, got <${state.navRole}>`)}
        if (!state.navLabel) {fail("ERROR: the nav landmark has no accessible name")}
        // innerText is the *rendered* text, and the header is uppercased by text-transform
        if (state.header?.toLowerCase() != "on this page") {fail(`ERROR: header renders as ${state.header}`)}
        if (state.count != 9) {fail(`ERROR: expected 9 entries, got ${state.count}`)}
        if (state.hrefs.some(href => !href.startsWith("#"))) {
            fail(`ERROR: every entry must be an in-page anchor, got ${state.hrefs.join(",")}`)
        }
        // Every entry must actually point at something, or the highlight can never resolve
        if (state.targetsPresent != state.count) {
            fail(`ERROR: only ${state.targetsPresent} of ${state.count} entries point at an element that exists`)
        }
        // Indent follows level: entries 0/1 are level 1, entry 2 level 2, entry 7 level 3
        if (!(state.indents[2] > state.indents[1])) {
            fail(`ERROR: a level-2 entry is not indented past level 1 (${state.indents.join(",")})`)
        }
        if (!(state.indents[7] > state.indents[2])) {
            fail(`ERROR: a level-3 entry is not indented past level 2 (${state.indents.join(",")})`)
        }
    })

    itWrap("clicking a table of contents entry highlights it, and re-clicking does nothing", "table-of-contents", "#toc-nav", async (_selection: ElementHandle) => {
        // The click path is independent of the observer, so it is assertable here - and it covers
        // the early return in #setActive, which is what keeps scrolling through a long section
        // from touching the DOM at all.
        const result = await page.evaluate(() => {
            const scope = document.querySelector("#showcase-theme-light")!
            const nav = scope.querySelector(".vtd-table-of-contents")!
            const links = [...scope.querySelectorAll(".vtd-table-of-contents-link")] as HTMLAnchorElement[]
            const activeHref = () => {
                const link = scope.querySelector(".vtd-table-of-contents-link-active") as HTMLAnchorElement | null
                return link ? link.getAttribute("href") : null
            }
            links[4].click()
            const afterFirst = {href: activeHref(), current: scope.querySelectorAll("[aria-current]").length}

            const observer = new MutationObserver(() => {})
            observer.observe(nav, {childList: true, subtree: true, attributes: true, characterData: true})
            for (let i = 0; i < 20; i++) {
                links[4].click()
            }
            // Drain by hand - the callback is an async microtask and has not run in this block
            const records = observer.takeRecords().length
            observer.disconnect()

            links[7].click()
            return {
                afterFirst,
                repeatRecords: records,
                afterSecond: {href: activeHref(), current: scope.querySelectorAll("[aria-current]").length},
                expectedFirst: links[4].getAttribute("href"),
                expectedSecond: links[7].getAttribute("href"),
            }
        }) as {
            afterFirst: {href: string | null, current: number}
            repeatRecords: number
            afterSecond: {href: string | null, current: number}
            expectedFirst: string | null
            expectedSecond: string | null
        }

        if (result.afterFirst.href != result.expectedFirst) {
            fail(`ERROR: clicking an entry highlighted ${result.afterFirst.href}, expected ${result.expectedFirst}`)
        }
        if (result.afterFirst.current != 1) {
            fail(`ERROR: ${result.afterFirst.current} elements carry aria-current, expected 1`)
        }
        if (result.repeatRecords != 0) {
            fail(`ERROR: re-clicking the already-current entry produced ${result.repeatRecords} mutation record(s); it should produce none`)
        }
        if (result.afterSecond.href != result.expectedSecond) {
            fail(`ERROR: clicking a second entry highlighted ${result.afterSecond.href}, expected ${result.expectedSecond}`)
        }
        if (result.afterSecond.current != 1) {
            fail(`ERROR: after moving the highlight, ${result.afterSecond.current} elements carry aria-current, expected 1`)
        }
    })

    itWrap("tree nodes use the shared disclosure animation without its chrome", "tree", "#default-tree", async (_selection: ElementHandle) => {
        // Tree takes the mechanism from disclosure-view.tsx and not the look: a tree row is not a
        // header, so it keeps its own hover, chevron and indentation and must never pick up the
        // border box, header fill or content padding that Collapse and Accordion draw. The
        // animation itself is only assertable standalone here - see the Collapse test for why -
        // so this asserts the interception, which is what makes it work at all.
        const state = await page.evaluate(() => {
            const scope = document.querySelector("#showcase-theme-light")!
            const node = scope.querySelector(".vtd-tree-node") as HTMLDetailsElement
            const content = node.querySelector(".vtd-disclosure-content") as HTMLElement
            const inner = node.querySelector(".vtd-disclosure-content-inner") as HTMLElement
            const summary = node.querySelector(".vtd-tree-label") as HTMLElement
            const label = node.querySelector(".vtd-tree-label-text") as HTMLElement
            const nodeStyle = getComputedStyle(node)
            const before = {
                transition: getComputedStyle(content).transitionProperty,
                display: getComputedStyle(content).display,
                border: nodeStyle.borderTopWidth,
                radius: nodeStyle.borderTopLeftRadius,
                innerPadding: getComputedStyle(inner).paddingTop,
                open: node.open,
            }
            summary.click()
            const duringClose = {open: node.open, closing: node.classList.contains("vtd-disclosure-closing")}
            // A click on the label selects the node; it must not toggle or start a close
            const openBeforeLabel = node.open
            label.click()
            const afterLabel = {open: node.open, closing: node.classList.contains("vtd-disclosure-closing")}
            return {before, duringClose, openBeforeLabel, afterLabel}
        }) as {
            before: {transition: string, display: string, border: string, radius: string, innerPadding: string, open: boolean}
            duringClose: {open: boolean, closing: boolean}
            openBeforeLabel: boolean
            afterLabel: {open: boolean, closing: boolean}
        }

        if (!state.before.transition.includes("grid-template-rows") || state.before.display != "grid") {
            fail(`ERROR: a tree node's content is not set up to animate: ${state.before.display} / ${state.before.transition}`)
        }
        // The chrome must not have come along with the mechanism
        if (state.before.border != "0px" || state.before.radius != "0px") {
            fail(`ERROR: a tree node picked up the disclosure chrome - border ${state.before.border}, radius ${state.before.radius}`)
        }
        if (state.before.innerPadding != "0px") {
            fail(`ERROR: a tree node picked up the disclosure content padding (${state.before.innerPadding})`)
        }
        if (!state.before.open) {fail("ERROR: expected the first tree node to start open")}
        if (!state.duringClose.open || !state.duringClose.closing) {
            fail(`ERROR: the close was not intercepted - open=${state.duringClose.open} closing=${state.duringClose.closing}`)
        }
        // Selecting a label is not toggling
        if (state.afterLabel.open != state.openBeforeLabel || state.afterLabel.closing != state.duringClose.closing) {
            fail("ERROR: clicking a node's label changed its open state instead of only selecting it")
        }
    })

    itWrap("breadcrumbs show leading content and collapse a long trail", "breadcrumbs", "#collapsed-breadcrumbs", async (_selection: ElementHandle) => {
        const state = await page.evaluate(() => {
            const scope = document.querySelector("#showcase-theme-light")!
            const items = (id: string) => [...scope.querySelector("#" + id)!.querySelectorAll(".vtd-breadcrumbs-item")]
            const collapsed = scope.querySelector("#collapsed-breadcrumbs")!
            const expander = collapsed.querySelector(".vtd-menu-trigger") as HTMLElement
            const details = expander.closest("details") as HTMLDetailsElement
            const before = details.open
            expander.click()
            return {
                // Seven crumbs at maxItems 4 render as first + expander + the last two
                collapsedCount: items("collapsed-breadcrumbs").length,
                collapsedTexts: items("collapsed-breadcrumbs").map(li =>
                    (li as HTMLElement).innerText.replace(/\s+/g, " ").replace(/ \/ $/, "").trim()),
                separators: collapsed.querySelectorAll(".vtd-breadcrumbs-separator").length,
                current: collapsed.querySelectorAll("[aria-current='page']").length,
                expanderLabel: expander.getAttribute("aria-label"),
                openBefore: before,
                openAfter: details.open,
                hidden: [...details.querySelectorAll(".vtd-menu-item")].map(a => (a as HTMLElement).innerText.trim()),
                // A trail short enough to fit must not collapse even with maxItems set
                shortCount: items("uncollapsed-breadcrumbs").length,
                shortHasExpander: !!scope.querySelector("#uncollapsed-breadcrumbs .vtd-menu-trigger"),
                // The leading slot renders real components, not just a string
                leadingSlots: scope.querySelectorAll("#leading-breadcrumbs .vtd-breadcrumbs-leading").length,
                leadingHasAvatar: !!scope.querySelector("#leading-breadcrumbs .vtd-breadcrumbs-leading .vtd-avatar"),
                leadingKeepsLabel: (scope.querySelector("#leading-breadcrumbs .vtd-breadcrumbs-crumb") as HTMLElement).innerText.includes("Acme"),
            }
        }) as {
            collapsedCount: number, collapsedTexts: string[], separators: number, current: number
            expanderLabel: string | null, openBefore: boolean, openAfter: boolean, hidden: string[]
            shortCount: number, shortHasExpander: boolean
            leadingSlots: number, leadingHasAvatar: boolean, leadingKeepsLabel: boolean
        }

        if (state.collapsedCount != 4) {
            fail(`ERROR: seven crumbs at maxItems 4 rendered ${state.collapsedCount} slots: ${state.collapsedTexts.join(" | ")}`)
        }
        // The two ends of the trail are the ones that survive
        if (!state.collapsedTexts[0].startsWith("Home")) {fail(`ERROR: the root crumb was collapsed away (${state.collapsedTexts.join(" | ")})`)}
        if (state.collapsedTexts[3] != "Current page") {fail(`ERROR: the current page is not last (${state.collapsedTexts.join(" | ")})`)}
        if (state.current != 1) {fail(`ERROR: ${state.current} crumbs marked aria-current, expected 1`)}
        // One separator after every crumb except the very last
        if (state.separators != state.collapsedCount - 1) {
            fail(`ERROR: ${state.collapsedCount} crumbs but ${state.separators} separators`)
        }
        if (!state.expanderLabel) {fail("ERROR: the expander has no accessible name")}
        if (state.openBefore || !state.openAfter) {
            fail(`ERROR: the expander did not open on click (${state.openBefore} -> ${state.openAfter})`)
        }
        if (state.hidden.join(",") != "Level two,Level three,Level four,Level five") {
            fail(`ERROR: the expander hides the wrong crumbs: ${state.hidden.join(",")}`)
        }
        if (state.shortCount != 3 || state.shortHasExpander) {
            fail(`ERROR: a trail that fits inside maxItems collapsed anyway (${state.shortCount} slots, expander=${state.shortHasExpander})`)
        }
        if (state.leadingSlots != 2 || !state.leadingHasAvatar) {
            fail(`ERROR: leading content did not render (${state.leadingSlots} slots, avatar=${state.leadingHasAvatar})`)
        }
        if (!state.leadingKeepsLabel) {fail("ERROR: a crumb's leading content replaced its label instead of preceding it")}
    })


    /**
     * One assignment to `CommonThemeOptions` has to reach every component that means the same thing
     * by that symbol, and a per-component assignment has to beat it for that component alone.
     *
     * Two of these assertions would have been impossible to write before the shared object existed:
     * `Steps`' completed-step check and `Pagination`'s gap were literal glyphs in the markup with no
     * override of any kind, so no consumer could have changed them at all. Deleting the delegation
     * (capturing `CommonThemeOptions[field]` when the component's module is evaluated instead of
     * reading it on every access) makes every `after` value below stay at the package default,
     * because the page sets these long after `pagination.tsx` and friends were evaluated.
     */
    itWrap("one shared symbol reaches every component that means the same thing by it", "theme-options", "#symbols-close", async (_selection: ElementHandle) => {
        const read = () => page.evaluate(() => {
            const scope = document.getElementById("showcase-theme-light") as HTMLElement
            // A drawn glyph reads as "glyph:" and its path, so the defaults are told apart as well as text overrides
            const text = (selector: string) => {
                const el = scope.querySelector(selector) as HTMLElement | null
                if (!el) {return "(missing)"}
                const words = el.innerText.trim()
                const path = el.querySelector(".vtd-icon path")
                return words || (path ? `glyph:${path.getAttribute("d")}` : "")
            }
            return {
                alertDismiss: text("#symbols-close .vtd-alert-dismiss"),
                tagRemove: text("#symbols-close .vtd-tag-remove"),
                // The first pagination button is previous; Steps' first marker is a completed step
                pagerPrev: text("#symbols-prev-next .vtd-pagination button"),
                stepsDone: text("#symbols-confirm .vtd-steps-marker"),
                crumbsCollapse: text("#symbols-collapse .vtd-menu-trigger"),
            }
        }) as Promise<Record<string, string>>

        const before = await read()
        // The package defaults: Glyphs.cross, .chevronLeft, .tick and .dots
        const cross = "glyph:M7.5 7.5l9 9M16.5 7.5l-9 9"
        if (before.alertDismiss != cross || before.tagRemove != cross) {
            fail(`ERROR: the close glyph did not start at the package default: ${JSON.stringify(before)}`)
        }
        if (before.pagerPrev != "glyph:M15 6l-6 6 6 6" || before.stepsDone != "glyph:M5 12.5l4.5 4.5L19 7.5" || before.crumbsCollapse != "glyph:M6 12h0M12 12h0M18 12h0") {
            fail(`ERROR: a shared glyph did not start at its package default: ${JSON.stringify(before)}`)
        }

        for (const id of ["set-common-close", "set-common-prev", "set-common-confirm", "set-common-collapse"]) {
            await page.evaluate(`document.getElementById("${id}").click()`)
        }
        const after = await read()
        // Two components, two different field names (dismissSymbol/removeSymbol), one assignment
        if (after.alertDismiss != "CLOSE" || after.tagRemove != "CLOSE") {
            fail(`ERROR: CommonThemeOptions.closeSymbol did not reach both components: ${JSON.stringify(after)}`)
        }
        if (after.pagerPrev != "PREV") {fail(`ERROR: prevSymbol did not reach Pagination: ${after.pagerPrev}`)}
        if (after.stepsDone != "YES") {fail(`ERROR: confirmSymbol did not reach Steps, which had it hardcoded: ${after.stepsDone}`)}
        if (after.crumbsCollapse != "MORE") {fail(`ERROR: collapseSymbol did not reach the Breadcrumbs expander: ${after.crumbsCollapse}`)}

        // A per-component override wins, and only for that component
        await page.evaluate(`document.getElementById("set-pagination-prev").click()`)
        const overridden = await read()
        if (overridden.pagerPrev != "PAGER-ONLY") {
            fail(`ERROR: PaginationThemeOptions.prevSymbol did not beat the shared one: ${overridden.pagerPrev}`)
        }
        if (overridden.alertDismiss != "CLOSE") {
            fail(`ERROR: a per-component override leaked into another component: ${JSON.stringify(overridden)}`)
        }

        // resetThemeOptions restores the package defaults, which nothing else can once a field has
        // been assigned over - the original function is gone unless the accessor kept it
        await page.evaluate(`document.getElementById("reset-symbols").click()`)
        const reset = await read()
        if (JSON.stringify(reset) != JSON.stringify(before)) {
            fail(`ERROR: reset left ${JSON.stringify(reset)}, expected ${JSON.stringify(before)}`)
        }
    })


    // A number box's min and max only bound its steppers natively; InputNumber holds a typed value
    // to them - max (and a whole step) while typing, min once committed, so "2" can become "20".
    itWrap("InputNumber holds a typed value to its min, max and step", "input-number", "#ranged-input-number", async (_selection: ElementHandle) => {
        const result = await page.evaluate(`(() => {
            const type = (id, value, commit) => {
                const input = document.querySelector('#showcase-theme-light #' + id + ' input')
                input.value = value
                input.dispatchEvent(new Event("input", {bubbles: true}))
                if (commit) {input.dispatchEvent(new Event("change", {bubbles: true}))}
                return input.value + "|" + (input.dataset.seen ?? "")
            }
            return {
                pastMax: type("ranged-input-number", "999", false),
                typingUnderMin: type("ranged-input-number", "2", false),
                committedUnderMin: type("ranged-input-number", "2", true),
                fraction: type("ranged-input-number", "7.5", false),
                within: type("ranged-input-number", "20", true),
                unheld: type("unheld-input-number", "999", true),
                halfStep: type("half-step-input-number", "2.5", true),
            }
        })()`)
        assertEquals(result, {
            pastMax: "50|50",
            typingUnderMin: "2|2",
            committedUnderMin: "5|5",
            fraction: "7|7",
            within: "20|20",
            unheld: "999|",
            halfStep: "2.5|",
        })
    })

    /**
     * A no-match state must not be English, and must be overridable.
     *
     * `Combobox` rendered a baked-in "No matches" with no attr and no theme option, which survived
     * an audit that claimed to have swept the whole package - it was invisible because it is not a
     * *default* anywhere, just a literal inside a `replaceChildren` in a private method. The
     * assertion is deliberately "contains no latin letters" rather than "is not the string
     * \u0022No matches\u0022", so swapping one English phrase for another cannot make it pass.
     */
    itWrap("a no-match state is language-agnostic and overridable", "combobox", "#default-combobox", async (_selection: ElementHandle) => {
        const noMatchIn = (containerId: string) => page.evaluate(`(() => {
            const scope = document.getElementById(${JSON.stringify(containerId)})
            const input = scope.querySelector("input.vtd-combobox")
            input.focus()
            input.value = "zzzznothingmatchesthis"
            input.dispatchEvent(new Event("input", {bubbles: true}))
            const empty = scope.querySelector(".vtd-combobox-empty")
            if (!empty) {return "(no empty node rendered)"}
            const path = empty.querySelector(".vtd-icon path")
            return empty.innerText.trim() || (path ? "glyph:" + path.getAttribute("d") : "")
        })()`) as Promise<string>

        const fallback = await noMatchIn("default-combobox")
        // A drawn glyph reads as "glyph:" and its path; only words can be language-specific
        if (!fallback.startsWith("glyph:") && /[A-Za-z]/.test(fallback)) {
            fail(`ERROR: the default no-match state renders language-specific text: ${JSON.stringify(fallback)}`)
        }
        if (!fallback.startsWith("glyph:M4 13.5l2.4-6.3")) {
            fail(`ERROR: expected the shared empty symbol for an unset noMatchMessage, got ${JSON.stringify(fallback)}`)
        }

        const worded = await noMatchIn("worded-combobox")
        if (worded != "Rien ne correspond") {
            fail(`ERROR: noMatchMessage was ignored, got ${JSON.stringify(worded)}`)
        }
    })


    itWrap("a combobox with maxLength stops accepting characters at it", "combobox", "#capped-combobox", async (_selection: ElementHandle) => {
        const input = await page.$("#showcase-theme-light #capped-combobox input.vtd-combobox")
        if (!input) {fail("ERROR: the capped combobox is missing")}
        await input!.click()
        await page.keyboard.type("twelve chars")
        const value = await page.evaluate(`document.querySelector("#showcase-theme-light #capped-combobox input.vtd-combobox").value`)
        if (value != "twelve cha") {fail(`ERROR: typing past the limit left ${JSON.stringify(value)}`)}
    })

    itWrap("hideWhenEmpty keeps the panel closed while nothing matches, and opens it when something does", "combobox", "#quiet-combobox", async (_selection: ElementHandle) => {
        const typed = (text: string) => page.evaluate(`(() => {
            const scope = document.querySelector("#showcase-theme-light #quiet-combobox")
            const input = scope.querySelector("input.vtd-combobox")
            input.focus()
            input.value = ${JSON.stringify(text)}
            input.dispatchEvent(new Event("input", {bubbles: true}))
            const panel = scope.querySelector(".vtd-combobox-panel")
            return {open: panel.classList.contains("vtd-combobox-panel-open"), empty: !!scope.querySelector(".vtd-combobox-empty:not([hidden])")}
        })()`) as Promise<{open: boolean, empty: boolean}>
        // Three times over, so a state left behind by one keystroke shows in the next
        for (let i = 0; i < 3; i++) {
            assertEquals(await typed("zzzznothingmatchesthis"), {open: false, empty: false})
            const some = await typed("a")
            assertEquals(some.open, true)
        }
    })

    /**
     * Suggestions that arrive as the reader types (`filter={false}` and `setOptions()`) are shown
     * as given - a server's matches needn't contain the typed text - each with its second line,
     * and picking one hands the option itself to `onSelectOption`.
     */
    /**
     * Suggestions of more than one kind - an address book's people and groups - each under a
     * heading, so a reader can tell them apart, in a list as wide as the suggestions need rather
     * than as narrow as the field: squeezed to the field, a name and an address wrapped into a
     * jumble. Groups follow the order they first appear, and the arrow keys walk the list as shown.
     */
    itWrap("grouped suggestions sit under their headings, wider than a narrow field, and the keys follow them", "combobox", "#grouped-combobox", async (_selection: ElementHandle) => {
        await page.evaluate(`(() => {
            const input = document.querySelector("#showcase-theme-light #grouped-combobox input.vtd-combobox")
            input.focus()
            input.value = "ro"
            input.dispatchEvent(new Event("input", {bubbles: true}))
        })()`)
        // The pretend server answers after a moment, later under a loaded test run: wait for it, up to 3s
        for (let tries = 0; tries < 60 && !await page.evaluate(`!!document.querySelector("#showcase-theme-light #grouped-combobox .vtd-combobox-option")`); tries++) {
            await new Promise(resolve => setTimeout(resolve, 50))
        }
        const shown = await page.evaluate(`(() => {
            const scope = document.querySelector("#showcase-theme-light #grouped-combobox")
            const panel = scope.querySelector(".vtd-combobox-panel")
            const groups = [...panel.querySelectorAll("ul[role=group]")].map(g => ({
                heading: document.getElementById(g.getAttribute("aria-labelledby")).innerText.trim(),
                options: [...g.querySelectorAll("[role=option]")].map(o => o.querySelector(".vtd-combobox-option-text").firstChild.textContent.trim()),
                avatars: g.querySelectorAll(".vtd-combobox-option-leading").length
            }))
            const box = panel.getBoundingClientRect()
            return {groups, panelWidth: box.width, inputWidth: scope.querySelector("input").getBoundingClientRect().width, right: box.right, viewport: window.innerWidth}
        })()`) as {groups: {heading: string, options: string[], avatars: number}[], panelWidth: number, inputWidth: number, right: number, viewport: number}
        const expected = [{heading: "People", options: ["Grandma Rose", "Sam"], avatars: 2}, {heading: "Groups", options: ["Room 12 families"], avatars: 1}]
        if (JSON.stringify(shown.groups) != JSON.stringify(expected)) {
            fail(`ERROR: grouped suggestions weren't under their headings in order: ${JSON.stringify(shown.groups)}`)
        }
        if (!(shown.panelWidth > shown.inputWidth + 20) || shown.right > shown.viewport) {
            fail(`ERROR: the list should be wider than the narrow field and stay in the window: ${JSON.stringify(shown)}`)
        }
        // Down twice from the first: Sam, then the group - the order shown, not the order given
        const highlighted = await page.evaluate(`(() => {
            const input = document.querySelector("#showcase-theme-light #grouped-combobox input.vtd-combobox")
            for (let i = 0; i < 2; i++) {input.dispatchEvent(new KeyboardEvent("keydown", {key: "ArrowDown", bubbles: true}))}
            return document.querySelector("#showcase-theme-light #grouped-combobox .vtd-combobox-option-highlighted .vtd-combobox-option-text").firstChild.textContent.trim()
        })()`)
        if (highlighted != "Room 12 families") {
            fail(`ERROR: the arrow keys didn't follow the list as shown: ${highlighted}`)
        }
    })

    itWrap("a combobox shows fetched suggestions as given and reports the pick", "combobox", "#async-combobox", async (_selection: ElementHandle) => {
        await page.evaluate(`(() => {
            const input = document.querySelector("#showcase-theme-light #async-combobox input.vtd-combobox")
            input.focus()
            input.value = "pizza"
            input.dispatchEvent(new Event("input", {bubbles: true}))
        })()`)
        // The pretend server answers after a moment, later under a loaded test run: wait for it, up to 3s
        for (let tries = 0; tries < 60 && !await page.evaluate(`!!document.querySelector("#showcase-theme-light #async-combobox .vtd-combobox-option")`); tries++) {
            await new Promise(resolve => setTimeout(resolve, 50))
        }
        const shown = await page.evaluate(`[...document.querySelectorAll("#showcase-theme-light #async-combobox .vtd-combobox-option")].map(li => li.innerText.replace(/\\s+/g, " ").trim())`) as string[]
        if (JSON.stringify(shown) != JSON.stringify(["Rosie's 41 Main St", "Maple Park 200 Maple Ave"])) {
            fail(`ERROR: fetched suggestions weren't shown as given: ${JSON.stringify(shown)}`)
        }
        await page.evaluate(`document.querySelectorAll("#showcase-theme-light #async-combobox .vtd-combobox-option")[1].click()`)
        const picked = await page.evaluate(`({picked: globalThis.picked, value: document.querySelector("#showcase-theme-light #async-combobox input.vtd-combobox").value})`) as {picked: string, value: string}
        if (picked.picked != "place-2" || picked.value != "place-2") {
            fail(`ERROR: onSelectOption didn't get the picked option: ${JSON.stringify(picked)}`)
        }
    })


    /**
     * `Tree`'s open/closed state has to be readable and drivable from outside, which is what makes
     * a filterable tree possible at all: reveal the branch holding a match, then put the reader's
     * own expansions back when the filter clears.
     *
     * The subtle one is `onToggle` firing *after* the state has changed. It is driven by the
     * element's own `toggle` event for that reason - reporting from the click handler instead
     * looks correct and is a frame early, so the obvious `onToggle` handler (read `getOpenKeys()`)
     * silently sees the previous state. The showcase's sidebar lost every expansion that way.
     */
    itWrap("tree open state can be read and driven from outside", "tree", "#default-tree", async (_selection: ElementHandle) => {
        const read = () => page.evaluate(`(() => {
            const scope = document.getElementById("showcase-theme-light")
            return {
                reported: scope.querySelector("#tree-open-keys").innerText.trim(),
                open: [...scope.querySelectorAll("#default-tree .vtd-tree-node")]
                    .filter((d) => d.open && !d.classList.contains("vtd-disclosure-closing"))
                    .map((d) => d.querySelector(".vtd-tree-label").innerText.trim()),
            }
        })()`) as Promise<{reported: string, open: string[]}>

        const click = (id: string) => page.evaluate(`document.getElementById("showcase-theme-light").querySelector("#${id}").click()`)

        // defaultOpen puts one branch open before anything is clicked
        const initial = await read()
        if (initial.open.join(",") != "src") {
            fail(`ERROR: expected only the defaultOpen branch open, got ${JSON.stringify(initial.open)}`)
        }

        // setOpenKeys over every branch key, then none
        await click("tree-expand-all")
        const expanded = await read()
        if (expanded.open.length != 2) {
            fail(`ERROR: expand-all left ${expanded.open.length} branches open, expected 2: ${JSON.stringify(expanded.open)}`)
        }
        // onToggle reports after the change, so what it saw must match what is actually open
        if (expanded.reported != "Open: src,components") {
            fail(`ERROR: onToggle reported stale state after expand-all: ${JSON.stringify(expanded.reported)}`)
        }

        await click("tree-collapse-all")
        const collapsed = await read()
        if (collapsed.open.length != 0) {
            fail(`ERROR: collapse-all left branches open: ${JSON.stringify(collapsed.open)}`)
        }
        if (collapsed.reported != "Open: (none)") {
            fail(`ERROR: onToggle reported stale state after collapse-all: ${JSON.stringify(collapsed.reported)}`)
        }

        // reveal() opens a leaf's whole ancestor chain. setOpen("components") alone would leave it
        // open inside a closed "src" - on screen that is indistinguishable from nothing happening.
        await click("tree-reveal-card")
        const revealed = await read()
        if (!revealed.open.includes("src") || !revealed.open.includes("components")) {
            fail(`ERROR: reveal did not open the leaf's whole ancestor chain: ${JSON.stringify(revealed.open)}`)
        }
    })

    /**
     * A leaf with no `onSelect` must not claim to be a button.
     *
     * It used to render `role="button" tabindex="0"` whether or not anything was listening, so a
     * keyboard user could focus it and press Enter to no effect - and a `Link` in `label` ended up
     * as a link inside a button. Leaving `onSelect` unset is how the showcase's sidebar nav lets
     * its `NavLink`s own their own clicks.
     */
    itWrap("a tree leaf is only a button when something is listening", "tree", "#linked-tree", async (_selection: ElementHandle) => {
        const shapes = await page.evaluate(`(() => {
            const scope = document.getElementById("showcase-theme-light")
            const describe = (selector) => {
                const leaf = scope.querySelector(selector + " .vtd-tree-leaf")
                return {role: leaf.getAttribute("role"), tabindex: leaf.getAttribute("tabindex"), links: leaf.querySelectorAll("a").length}
            }
            return {selectable: describe("#default-tree"), linked: describe("#linked-tree")}
        })()`) as {selectable: {role: string | null, tabindex: string | null, links: number}, linked: {role: string | null, tabindex: string | null, links: number}}

        if (shapes.selectable.role != "button" || shapes.selectable.tabindex != "0") {
            fail(`ERROR: a leaf with onSelect is not focusable as a button: ${JSON.stringify(shapes.selectable)}`)
        }
        if (shapes.linked.role != null || shapes.linked.tabindex != null) {
            fail(`ERROR: a leaf without onSelect still claims to be a button: ${JSON.stringify(shapes.linked)}`)
        }
        if (shapes.linked.links != 1) {
            fail(`ERROR: expected the link in the label to be the only control: ${JSON.stringify(shapes.linked)}`)
        }
    })


    /**
     * A submenu's entries must not be reachable until it is opened, and a divider must belong to
     * the entry below it.
     *
     * The reachable set is queried from the DOM on every keypress rather than captured once,
     * because opening a submenu changes it - a list built at construction either skips the
     * submenu's entries or offers entries nobody can see.
     */
    itWrap("menu submenus stay closed until asked, and dividers group what follows", "menu", "#nested-menu", async (_selection: ElementHandle) => {
        const read = () => page.evaluate(`(() => {
            const menu = document.getElementById("showcase-theme-light").querySelector("#nested-menu")
            const parent = menu.querySelector(".vtd-menu-item-parent")
            return {
                open: menu.open,
                visible: [...menu.querySelectorAll(".vtd-menu-item")]
                    .filter((el) => el.checkVisibility({checkVisibilityCSS: true}))
                    .map((el) => el.innerText.trim()),
                expanded: parent.getAttribute("aria-expanded"),
                dividers: menu.querySelectorAll(".vtd-menu-entry-divided").length,
                dividerOn: menu.querySelector(".vtd-menu-entry-divided .vtd-menu-item").innerText.trim(),
            }
        })()`) as Promise<{open: boolean, visible: string[], expanded: string, dividers: number, dividerOn: string}>

        await page.evaluate(`document.getElementById("showcase-theme-light").querySelector("#nested-menu .vtd-menu-trigger").click()`)
        const opened = await read()
        if (!opened.open) {fail("ERROR: the menu did not open")}
        if (opened.visible.includes("Members")) {
            fail(`ERROR: a submenu's entries are reachable before it opens: ${JSON.stringify(opened.visible)}`)
        }
        if (opened.expanded != "false") {fail(`ERROR: a closed submenu reports aria-expanded=${opened.expanded}`)}
        // "Sign out" carries dividerBefore; the first entry's would be ignored, so exactly one rule
        if (opened.dividers != 1) {fail(`ERROR: expected 1 divider, got ${opened.dividers}`)}
        if (opened.dividerOn != "Sign out") {fail(`ERROR: the divider landed on ${JSON.stringify(opened.dividerOn)}`)}

        // ArrowRight enters the submenu, ArrowLeft comes back out and closes it behind itself
        await page.evaluate(`(() => {
            const parent = document.getElementById("showcase-theme-light").querySelector("#nested-menu .vtd-menu-item-parent")
            parent.focus()
            parent.dispatchEvent(new KeyboardEvent("keydown", {key: "ArrowRight", bubbles: true}))
        })()`)
        const entered = await read()
        if (!entered.visible.includes("Members")) {
            fail(`ERROR: ArrowRight did not open the submenu: ${JSON.stringify(entered.visible)}`)
        }
        if (entered.visible.includes("Europe")) {fail("ERROR: a second-level submenu opened unasked")}
        if (entered.expanded != "true") {fail(`ERROR: an open submenu reports aria-expanded=${entered.expanded}`)}

        await page.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", {key: "ArrowLeft", bubbles: true}))`)
        const left = await read()
        if (left.visible.includes("Members")) {
            fail(`ERROR: ArrowLeft left the submenu open: ${JSON.stringify(left.visible)}`)
        }
    })


    /**
     * An entry that acts rather than navigates can ask to stay put.
     *
     * The default is still to close - that is what a navigational entry needs - so this asserts the
     * opt-in specifically: the menu open, the submenu it lives in open, and the row in the same
     * place it was clicked in. Deleting `keepOpen` from the item, or the early return from `Menu`'s
     * click handler, fails all three.
     */
    itWrap("a keepOpen entry acts without closing the menu around it", "menu", "#nested-menu", async (_selection: ElementHandle) => {
        // The plain entry clicked last is a link: wait for the page it opens, so that navigation
        // is over before the next test loads its own page
        const leaving = page.waitForNavigation()
        const result = await page.evaluate(`(() => {
            const menu = document.getElementById("showcase-theme-light").querySelector("#nested-menu")
            menu.querySelector(".vtd-menu-trigger").click()
            menu.querySelector(".vtd-menu-item-parent").click()
            const items = [...menu.querySelectorAll(".vtd-menu-sublist .vtd-menu-item")]
            const keeper = items.find((el) => el.innerText.trim() == "Compact rows")
            const navigator = items.find((el) => el.innerText.trim() == "Members")
            const before = Math.round(keeper.getBoundingClientRect().top)
            const countBefore = document.getElementById("showcase-theme-light").querySelector("#menu-click-count").innerText
            keeper.click()
            const kept = {
                open: menu.open,
                submenuOpen: !!menu.querySelector(".vtd-menu-entry-open"),
                moved: Math.round(keeper.getBoundingClientRect().top) - before,
                counted: document.getElementById("showcase-theme-light").querySelector("#menu-click-count").innerText != countBefore,
            }
            // ...and the entry beside it, with no keepOpen, still closes the whole thing
            navigator.click()
            return {...kept, closedAfterPlainItem: !menu.open}
        })()`) as {open: boolean, submenuOpen: boolean, moved: number, counted: boolean, closedAfterPlainItem: boolean}
        await leaving

        if (!result.counted) {fail("ERROR: a keepOpen entry did not run its onClick")}
        if (!result.open) {fail("ERROR: a keepOpen entry closed the menu")}
        if (!result.submenuOpen) {fail("ERROR: a keepOpen entry closed the submenu it lives in")}
        if (result.moved != 0) {fail(`ERROR: a keepOpen entry moved ${result.moved}px out from under the pointer`)}
        if (!result.closedAfterPlainItem) {fail("ERROR: an ordinary entry no longer closes the menu")}
    })

    /**
     * One focus ring, for every control on a page.
     *
     * It was twenty-two different treatments before - rings of 1px and 2px, offsets of 0, 1 and 2,
     * some drawn as a border colour change, five that turned the outline off entirely, and Button
     * marking focus with a red `--accent` border. This tabs a page holding most of the package and
     * asserts the ring is a single shape, because the value of a focus indicator is that it is the
     * *same* everywhere: a reader who has to learn a new one per control has been given nothing.
     *
     * The element that shows the ring is not always the one that has focus - Checkbox, RadioButton,
     * Toggle, Rate and Upload all focus a 0x0 transparent input and draw the ring on the visible
     * control beside it - so this follows that hop rather than reading the input.
     */
    itWrap("every control draws the same focus ring", "showcase", "body", async (_selection: ElementHandle) => {
        const shapes = new Map<string, string[]>()
        for (let i = 0; i < 60; i++) {
            await page.keyboard.press("Tab")
            const info = await page.evaluate(`(() => {
                const el = document.activeElement
                if (!el || el === document.body) { return null }
                let shown = el
                if (getComputedStyle(el).outlineStyle === "none" || el.getBoundingClientRect().width < 2) {
                    const sib = el.parentElement ? [...el.parentElement.children].find((c) => c !== el && getComputedStyle(c).outlineStyle !== "none") : null
                    shown = sib || el.closest(".vtd-upload") || el
                }
                const cls = [...shown.classList].filter((c) => c.startsWith("vtd-")).join(".")
                const cs = getComputedStyle(shown)
                // Only this package's own controls: a gallery page's own bare markup keeps the
                // browser's ring, correctly
                if (!cls) { return {skip: true} }
                return {cls, shape: cs.outlineStyle + " " + cs.outlineWidth + " " + cs.outlineOffset}
            })()`) as {skip?: boolean, cls?: string, shape?: string} | null
            if (!info) { break }
            if (info.skip || !info.shape) { continue }
            shapes.set(info.shape, [...(shapes.get(info.shape) ?? []), info.cls!])
        }
        const found = [...shapes.keys()]
        if (found.length == 0) {fail("ERROR: tabbing reached no velodesign control at all, so this proves nothing")}
        if (found.length != 1) {
            fail(`ERROR: ${found.length} different focus rings: ${found.map((f) => f + " on " + (shapes.get(f) ?? []).slice(0, 4).join(",")).join(" | ")}`)
        }
        // ...and it is the designed one, not the browser's default, which reports as "auto"
        if (found[0] != "solid 2px 2px") {fail(`ERROR: the ring is ${JSON.stringify(found[0])}, expected a solid 2px ring offset 2px`)}
    })

    /**
     * A code block takes a tab stop only when it has something to scroll.
     *
     * It used to set `tabindex="0"` and `role="region"` unconditionally, so every snippet on a page
     * was its own tab stop with nothing to do there and announced its own landmark. Neither is set
     * now: Chrome, Edge and Firefox make a scroll container focusable exactly when it overflows, so
     * the assertion is that the count of focusable blocks equals the count of overflowing ones -
     * which also fails if someone puts the static tabindex back.
     */
    itWrap("a code block is focusable only when it actually scrolls", "code-block", "#code-tsx", async (_selection: ElementHandle) => {
        const counts = await page.evaluate(`(() => {
            const scope = document.getElementById("showcase-theme-light")
            const blocks = [...scope.querySelectorAll(".vtd-code-block")]
            return {
                total: blocks.length,
                scrolls: blocks.filter((b) => b.scrollWidth > b.clientWidth + 1).length,
                withTabindex: blocks.filter((b) => b.hasAttribute("tabindex")).length,
                landmarks: scope.querySelectorAll("[role=region]").length,
            }
        })()`) as {total: number, scrolls: number, withTabindex: number, landmarks: number}

        if (counts.withTabindex != 0) {fail(`ERROR: ${counts.withTabindex} code blocks set a static tabindex`)}
        if (counts.landmarks != 0) {fail(`ERROR: ${counts.landmarks} code blocks announce themselves as landmarks`)}
        if (counts.scrolls == 0 || counts.scrolls == counts.total) {
            fail(`ERROR: ${counts.scrolls} of ${counts.total} blocks scroll - the fixture needs both kinds for this to prove anything`)
        }

        const stops = new Set<string>()
        for (let i = 0; i < 60; i++) {
            await page.keyboard.press("Tab")
            const hit = await page.evaluate(`(() => {
                const el = document.activeElement
                if (!el || el === document.body) { return null }
                const scope = document.getElementById("showcase-theme-light")
                if (!el.classList.contains("vtd-code-block") || !scope.contains(el)) { return "" }
                return (el.closest("div[id]") || {}).id || "?"
            })()`) as string | null
            if (hit === null) { break }
            if (hit) { stops.add(hit) }
        }
        if (stops.size != counts.scrolls) {
            fail(`ERROR: ${stops.size} code blocks take a tab stop but ${counts.scrolls} scroll: ${JSON.stringify([...stops])}`)
        }
    })

    /**
     * An element that butts straight up against the text beside it is still an element.
     *
     * `<div>Above<Divider/>Below</div>` lost `Divider` entirely: the guard that stops
     * `getComponent<Tree>` being read as a tag is a lookbehind for an identifier before the `<`,
     * and in JSX text there is one. The colour was the visible half; the damage was that with no
     * opening tag recognised there was no open tag for the following `/>` to close, so the element
     * depth never came back down and every keyword after it was treated as prose.
     *
     * Both halves are asserted, because the obvious fix - deleting the guard - trades one bug for
     * the other, and the generic on the second line is what catches that.
     */
    itWrap("a self-closing tag inside JSX text is highlighted, and a generic still is not", "code-block", "#code-void-tag", async (_selection: ElementHandle) => {
        const result = await page.evaluate(`(() => {
            const block = document.getElementById("showcase-theme-light").querySelector("#code-void-tag")
            const kindOf = (text) => [...block.querySelectorAll("span")]
                .filter((el) => el.textContent == text)
                .map((el) => el.className.replace("vtd-code-block-", ""))
            return {
                divider: kindOf("Divider"),
                div: kindOf("div"),
                tree: kindOf("Tree"),
                // Lossless, still: every character of the input survives the round trip
                text: block.innerText.replace(/^\s+|\s+$/g, ""),
            }
        })()`) as {divider: string[], div: string[], tree: string[], text: string}

        if (!result.divider.includes("tag")) {
            fail(`ERROR: a self-closing tag after JSX text is not highlighted as a tag: ${JSON.stringify(result.divider)}`)
        }
        if (!result.div.includes("tag")) {fail(`ERROR: the surrounding tag lost its highlight: ${JSON.stringify(result.div)}`)}
        // "Tree" appears twice in the sample: once as the generic argument of getComponent<Tree>
        // and once as the element after it. Exactly one of them may be a tag - and an untagged
        // token is emitted as a bare text node rather than an unstyled span, so the count of spans
        // saying "Tree" is the assertion. Two means the guard is gone.
        if (result.tree.length != 1 || result.tree[0] != "tag") {
            fail(`ERROR: expected exactly one highlighted Tree (the element, not the generic), got ${JSON.stringify(result.tree)}`)
        }
        if (!result.text.includes("getComponent<Tree>(<Tree nodes={nodes}/>)")) {
            fail(`ERROR: the generic line did not survive tokenizing: ${JSON.stringify(result.text)}`)
        }
        if (!result.text.includes("<div>Above<Divider/>Below</div>")) {
            fail(`ERROR: tokenizing was not lossless: ${JSON.stringify(result.text)}`)
        }
    })

    /**
     * A checkable group moves its own tick, and only within its own list.
     *
     * The scoping is the part worth pinning down: a menu may hold more than one group, and a
     * selection that reached across the whole menu would silently clear the other one on every
     * click. "Compact rows" sits in a sibling list with no `selected` at all, so it must keep the
     * plain `menuitem` role and be untouched by a pick in the Density group.
     */
    itWrap("a checkable menu group moves its tick within its own list", "menu", "#nested-menu", async (_selection: ElementHandle) => {
        const result = await page.evaluate(`(() => {
            const menu = document.getElementById("showcase-theme-light").querySelector("#nested-menu")
            menu.querySelector(".vtd-menu-trigger").click()
            // A checkable entry renders its tick inside itself, so innerText reads "(tick)Compact"
            // whether or not the tick is the visible one - the glyph is aria-hidden, which keeps it
            // out of the accessible name, but innerText is not an accessibility API and sees it.
            // Read the label past it rather than matching on the whole string.
            const label = (el) => [...el.childNodes]
                .filter((n) => !(n.nodeType == 1 && n.classList.contains("vtd-menu-check")))
                .map((n) => n.textContent).join("").trim()
            const parents = [...menu.querySelectorAll(".vtd-menu-item-parent")]
            parents.find((el) => label(el) == "Density").click()
            const density = [...menu.querySelectorAll(".vtd-menu-sublist .vtd-menu-item")]
                .filter((el) => ["Comfortable", "Compact"].includes(label(el)))
            const read = () => density.map((el) => label(el) + "=" + el.getAttribute("aria-checked"))
            const before = read()
            const tickShownBefore = density.map((el) => getComputedStyle(el.querySelector(".vtd-menu-check")).opacity)
            density.find((el) => label(el) == "Compact").click()
            return {
                before,
                after: read(),
                tickShownBefore,
                tickShownAfter: density.map((el) => getComputedStyle(el.querySelector(".vtd-menu-check")).opacity),
                roles: density.map((el) => el.getAttribute("role")),
                // An entry with no selected stays an ordinary menuitem with no tick of its own
                // (no backticks in here - they close the template literal this string lives in)
                plainRole: [...menu.querySelectorAll(".vtd-menu-item")]
                    .find((el) => label(el) == "Compact rows").getAttribute("role"),
                plainChecks: [...menu.querySelectorAll(".vtd-menu-item")]
                    .find((el) => label(el) == "Compact rows").querySelectorAll(".vtd-menu-check").length,
                stillOpen: menu.open,
            }
        })()`) as {before: string[], after: string[], tickShownBefore: string[], tickShownAfter: string[], roles: string[], plainRole: string, plainChecks: number, stillOpen: boolean}

        if (result.roles.some((r) => r != "menuitemradio")) {
            fail(`ERROR: a checkable entry is not a menuitemradio: ${JSON.stringify(result.roles)}`)
        }
        if (result.before.join(",") != "Comfortable=true,Compact=false") {
            fail(`ERROR: the group did not start with the declared selection: ${JSON.stringify(result.before)}`)
        }
        if (result.after.join(",") != "Comfortable=false,Compact=true") {
            fail(`ERROR: clicking did not move the selection: ${JSON.stringify(result.after)}`)
        }
        // The tick is drawn by opacity so the label never shifts - assert the visible half too,
        // or aria-checked could be right while nothing on screen changed
        if (result.tickShownBefore.join(",") != "1,0" || result.tickShownAfter.join(",") != "0,1") {
            fail(`ERROR: the tick does not follow aria-checked (${JSON.stringify(result.tickShownBefore)} then ${JSON.stringify(result.tickShownAfter)})`)
        }
        if (result.plainRole != "menuitem") {fail(`ERROR: an entry with no selected became a ${result.plainRole}`)}
        if (result.plainChecks != 0) {fail("ERROR: an entry with no selected reserved space for a tick")}
        if (!result.stillOpen) {fail("ERROR: picking in a checkable group closed the menu")}
    })


    /**
     * The collapsed rail must be a clean column of icons, including for a group the reader left
     * expanded - and it must still say which group holds the current page.
     *
     * A group's children collapse the grid track the disclosure animation already drives, rather
     * than keeping their height (`visibility`) or leaving in one frame (`display:none`). Under
     * `visibility` the rail grows a blank stretch where a group's entries would have been - a gap
     * several times the size of the others, which is what the spread check below catches.
     *
     * **Transitions are frozen for the length of this test**, because every part of the rail is now
     * reached by one: the panel's width, each label's opacity, the chevron's width, the children's
     * track. A transition never advances in this suite, so without freezing them every measurement
     * here reads the *pre-collapse* value and the whole test passes however wrong the component is.
     * With them off, `getBoundingClientRect` reports the state the rules actually declare. The
     * standalone check is what asserts that the motion between the two states happens at all.
     */
    itWrap("a collapsed sidebar is an even rail of icons, and still marks the active group", "sidebar", "#full-sidebar", async (_selection: ElementHandle) => {
        await page.evaluate(`(() => {
            const style = document.createElement("style")
            style.textContent = "*,*::before,*::after{transition:none !important;}"
            document.head.appendChild(style)
        })()`)
        const read = () => page.evaluate(`(() => {
            const scope = document.getElementById("showcase-theme-light").querySelector("#full-sidebar")
            const nav = scope.querySelector("nav.vtd-sidebar")
            const boxes = [...scope.querySelectorAll(".vtd-sidebar-icon")]
                .map((i) => i.getBoundingClientRect()).filter((b) => b.height > 0)
            const gaps = []
            for (let i = 1; i < boxes.length; i++) { gaps.push(Math.round(boxes[i].top - boxes[i - 1].top)) }
            return {
                collapsed: nav.classList.contains("vtd-sidebar-collapsed"),
                panelWidth: Math.round(scope.querySelector(".vtd-sidebar-panel").getBoundingClientRect().width),
                icons: boxes.length,
                gaps,
                // What must be gone from the rail is every entry's *text*, not its row: a top-level
                // entry's row is the rail row, and the link is that row now - it is supposed to
                // still be there, showing its icon and going to the same place a click on it
                // always did. So this counts labels with a real box, not links.
                //
                // Two mechanisms hide one, and neither check finds both. A group's children are
                // clipped by a grid track collapsed to zero height, so they keep a full-size box
                // and only the visibility:hidden that goes with it gives them away. A top-level
                // label is the opposite: capped to zero width and faded, so it stays visible to
                // checkVisibility and only the box gives it away. Require both.
                visibleLinks: [...scope.querySelectorAll(".vtd-sidebar-link .vtd-sidebar-label")]
                    .filter((el) => el.checkVisibility({checkVisibilityCSS: true}))
                    .filter((el) => el.getBoundingClientRect().width > 2).length,
                // Nothing may leave the document either - that is what display:none would cost,
                // and with it whatever a screen reader had to announce for the row
                linksInDom: scope.querySelectorAll(".vtd-sidebar-link").length,
                // The mechanism itself: an open group's content track is collapsed to no height,
                // which is what keeps the icons below it evenly spaced
                groupHeights: [...scope.querySelectorAll(".vtd-disclosure-content")]
                    .map((c) => Math.round(c.getBoundingClientRect().height)),
                // Each icon against the middle of its own row. A leaf row carries no padding, so
                // it is the one that goes wrong first if a label is left holding any width at all.
                offCentre: [...scope.querySelectorAll(".vtd-sidebar-icon")]
                    .filter((i) => i.getBoundingClientRect().height > 0)
                    .map((i) => {
                        const icon = i.getBoundingClientRect()
                        const row = i.closest(".vtd-tree-label, .vtd-tree-leaf").getBoundingClientRect()
                        return Math.round(((icon.left + icon.right) / 2) - ((row.left + row.right) / 2))
                    }),
                collapseWords: scope.querySelector(".vtd-sidebar-collapse").innerText.trim(),
                // The account row has to fill the sidebar the way every other row does. Menu's root
                // is display:inline-block like every overlay trigger, and the rule making it block
                // here is one class against one class - a tie, broken by mount order, which this
                // component loses because Menu's stylesheet mounts inside its own constructor.
                // Left inline-block it shrank to fit .vtd-menu-list's min-width:10em, so the row was
                // 160px wide however wide the sidebar was.
                profileWidth: Math.round(scope.querySelector(".vtd-sidebar-profile-menu").getBoundingClientRect().width),
                profileSlotWidth: Math.round(scope.querySelector(".vtd-sidebar-profile").getBoundingClientRect().width),
            }
        })()`) as Promise<{collapsed: boolean, panelWidth: number, icons: number, gaps: number[], visibleLinks: number, linksInDom: number, groupHeights: number[], offCentre: number[], collapseWords: string, profileWidth: number, profileSlotWidth: number}>

        const expanded = await read()
        // "Reports" is defaultOpen, so its entries are on screen before anything is collapsed
        if (expanded.visibleLinks < 3) {fail(`ERROR: the expanded sidebar shows ${expanded.visibleLinks} entries`)}
        // The control is an icon, not a word - it cannot assume a language
        if (expanded.collapseWords != "") {
            fail(`ERROR: the collapse control renders text: ${JSON.stringify(expanded.collapseWords)}`)
        }
        // Its own 0.4em of padding either side is all that may separate the two
        if (expanded.profileSlotWidth - expanded.profileWidth > 16) {
            fail(`ERROR: the account row is ${expanded.profileWidth}px inside a ${expanded.profileSlotWidth}px sidebar - it is not filling it`)
        }

        await page.evaluate(`document.getElementById("showcase-theme-light").querySelector("#full-sidebar .vtd-sidebar-collapse").click()`)
        // Move the pointer well clear, or hovering the rail expands it straight back
        await page.mouse.move(700, 700)
        const rail = await read()
        if (!rail.collapsed) {fail("ERROR: clicking the control did not put the sidebar into its collapsed state")}
        if (expanded.collapsed) {fail("ERROR: the sidebar started collapsed, so the click was not what changed it")}
        if (rail.panelWidth > 80) {fail(`ERROR: the panel is still ${rail.panelWidth}px wide on the rail`)}
        if (rail.icons != 3) {fail(`ERROR: expected 3 icons on the rail, got ${rail.icons}`)}
        // Nothing may still be *laid out*, and nothing may have left the document either
        if (rail.visibleLinks > 0) {
            fail(`ERROR: ${rail.visibleLinks} entry links are still laid out on the rail`)
        }
        if (rail.linksInDom != expanded.linksInDom) {
            fail(`ERROR: collapsing removed ${expanded.linksInDom - rail.linksInDom} links from the document rather than shrinking them`)
        }
        if (rail.groupHeights.some((h) => h > 0)) {
            fail(`ERROR: an open group still takes height on the rail: ${JSON.stringify(rail.groupHeights)}`)
        }
        if (!expanded.groupHeights.some((h) => h > 0)) {
            fail("ERROR: no group had any height before collapsing, so the check above proves nothing")
        }
        if (rail.offCentre.some((v) => Math.abs(v) > 2)) {
            fail(`ERROR: the rail's icons are not centred on their rows: ${JSON.stringify(rail.offCentre)}`)
        }
        const spread = Math.max(...rail.gaps) - Math.min(...rail.gaps)
        if (spread > 4) {
            fail(`ERROR: the rail's icons are unevenly spaced (${JSON.stringify(rail.gaps)}) - an expanded group is still taking height`)
        }

        // The active group has to be identifiable at rail width, where its label is not there to
        // be tinted - this is the only thing saying which section the reader is in
        const marked = await page.evaluate(`(() => {
            const scope = document.getElementById("showcase-theme-light").querySelector("#full-sidebar")
            const active = scope.querySelector(".vtd-sidebar-group-active")
            if (!active) { return {count: 0, barWidth: 0} }
            return {
                count: scope.querySelectorAll(".vtd-sidebar-group-active").length,
                barWidth: Math.round(parseFloat(getComputedStyle(active.querySelector(".vtd-tree-label"), "::after").width)),
            }
        })()`) as {count: number, barWidth: number}
        if (marked.count != 1) {fail(`ERROR: ${marked.count} groups marked active on the rail, expected 1`)}
        if (marked.barWidth < 1) {fail("ERROR: the active group's marker has no width on the rail")}
    })


    /**
     * The clear control appears only when there is something to clear, empties the field, and
     * fires the same events typing does.
     *
     * Whether it is shown is decided by `:placeholder-shown` rather than by script - which is why
     * a clearable field gets a placeholder of a single space when the consumer gives none, since
     * without any placeholder that selector never matches and the control would never appear.
     */
    itWrap("a clearable text box shows its control only when it has a value", "text-box", "#clearable-box", async (_selection: ElementHandle) => {
        const read = () => page.evaluate(`(() => {
            const scope = document.getElementById("showcase-theme-light")
            const wrapper = scope.querySelector("#clearable-box .vtd-text-box-wrapper")
            const input = wrapper.querySelector("input.vtd-text-box")
            const clear = wrapper.querySelector(".vtd-text-box-clear")
            return {
                wrapped: !!wrapper,
                clearShown: getComputedStyle(clear).display != "none",
                value: input.value,
                reported: scope.querySelector("#clearable-last-input").innerText.replace("last input:", "").trim(),
                // Exactly one field opted in, so exactly one wrapper - the other five inputs
                // must still be bare, which is the whole point of the default being off
                wrappers: scope.querySelectorAll(".vtd-text-box-wrapper").length,
                bareInputs: [...scope.querySelectorAll("input.vtd-text-box")]
                    .filter((el) => !el.closest(".vtd-text-box-wrapper")).length,
            }
        })()`) as Promise<{wrapped: boolean, clearShown: boolean, value: string, reported: string, wrappers: number, bareInputs: number}>

        const empty = await read()
        if (!empty.wrapped) {fail("ERROR: a clearable text box did not wrap its input")}
        if (empty.clearShown) {fail("ERROR: the clear control is shown on an empty field")}
        // A plain TextBox must be untouched by this - it still renders a bare input
        if (empty.wrappers != 1) {fail(`ERROR: ${empty.wrappers} wrappers rendered, expected exactly the one clearable field`)}
        if (empty.bareInputs != 6) {fail(`ERROR: ${empty.bareInputs} of the 6 plain text boxes are still bare inputs`)}

        await page.evaluate(`(() => {
            const input = document.getElementById("showcase-theme-light").querySelector("#clearable-box input.vtd-text-box")
            input.value = "tabs"
            input.dispatchEvent(new Event("input", {bubbles: true}))
        })()`)
        const typed = await read()
        if (!typed.clearShown) {fail("ERROR: the clear control stayed hidden once the field had a value")}
        if (typed.reported != "tabs") {fail(`ERROR: typing did not reach onInput, got ${JSON.stringify(typed.reported)}`)}

        await page.evaluate(`document.getElementById("showcase-theme-light").querySelector("#clearable-box .vtd-text-box-clear").click()`)
        const cleared = await read()
        if (cleared.value != "") {fail(`ERROR: clearing left ${JSON.stringify(cleared.value)} in the field`)}
        if (cleared.clearShown) {fail("ERROR: the clear control is still shown on a field it just emptied")}
        // Clearing has to look like typing to whoever is listening, or a filter never re-runs
        if (cleared.reported != "(empty)") {
            fail(`ERROR: clearing did not fire onInput, last saw ${JSON.stringify(cleared.reported)}`)
        }
    })

    // A field the server caps should stop the typing at the cap, not let a person write a paragraph
    // and then refuse the save
    itWrap("a text box with maxLength stops accepting characters at it", "text-box", "#max-length-box", async (_selection: ElementHandle) => {
        const limits = await page.evaluate(`(() => {
            const scope = document.getElementById("showcase-theme-light")
            return {
                capped: scope.querySelector("#max-length-box input.vtd-text-box").maxLength,
                // -1 is the DOM's "no limit": a TextBox without maxLength must not get one
                uncapped: scope.querySelector("#clearable-box input.vtd-text-box").maxLength,
            }
        })()`) as {capped: number, uncapped: number}
        if (limits.capped != 10) {fail(`ERROR: maxLength={10} rendered a limit of ${limits.capped}`)}
        if (limits.uncapped != -1) {fail(`ERROR: a text box without maxLength has a limit of ${limits.uncapped}`)}

        const input = await page.$("#showcase-theme-light #max-length-box input.vtd-text-box")
        if (!input) {fail("ERROR: the capped text box is missing")}
        await input!.click()
        await page.keyboard.type("twelve chars")
        const value = await page.evaluate(`document.querySelector("#showcase-theme-light #max-length-box input.vtd-text-box").value`)
        if (value != "twelve cha") {fail(`ERROR: typing past the limit left ${JSON.stringify(value)}`)}
    })


    // Every form control used to carry a 1ex leading margin, which sat it a little right of the
    // label above it in every FormField - and a Select stretched to its field kept its natural
    // width inside a wider wrapper, so the chevron (placed against the wrapper) floated outside
    // the box. Measured, not eyeballed: both read as "slightly off", never as broken.
    itWrap("form controls line up with their labels, and a stretched select keeps its chevron inside", "form", "#default-form", async (_selection: ElementHandle) => {
        const geometry = await page.evaluate(`(() => {
            const scope = document.getElementById("showcase-theme-light")
            const fields = [...scope.querySelectorAll("#default-form .vtd-form-field")]
            const offsets = fields.map((field) => {
                const label = field.querySelector(".vtd-form-field-label").getBoundingClientRect()
                const control = field.querySelector(".vtd-text-box, .vtd-select, .vtd-textarea").getBoundingClientRect()
                return Math.round(control.left - label.left)
            })
            const wrapper = scope.querySelector("#default-form .vtd-select-wrapper").getBoundingClientRect()
            const select = scope.querySelector("#default-form .vtd-select").getBoundingClientRect()
            const chevron = scope.querySelector("#default-form .vtd-select-chevron").getBoundingClientRect()
            return {offsets, wrapperWidth: Math.round(wrapper.width), selectWidth: Math.round(select.width),
                chevronInside: chevron.right <= select.right && chevron.left >= select.left}
        })()`) as {offsets: number[], wrapperWidth: number, selectWidth: number, chevronInside: boolean}
        if (geometry.offsets.length != 4) {fail(`ERROR: expected 4 fields, found ${geometry.offsets.length}`)}
        if (geometry.offsets.some((offset) => offset != 0)) {fail(`ERROR: controls sit off their labels by ${geometry.offsets.join(", ")}px`)}
        if (geometry.selectWidth != geometry.wrapperWidth) {fail(`ERROR: a ${geometry.wrapperWidth}px select wrapper holds a ${geometry.selectWidth}px select`)}
        if (!geometry.chevronInside) {fail("ERROR: the select's chevron sits outside the select")}
    })


    // A rule that lands on another component's element competes with that component's own rule at
    // equal specificity in the same layer, where source order decides - and the other component's
    // sheet mounts second whenever this one constructs it. Carousel's arrows lost that race to
    // `.vtd-button{position:relative}` and rendered in flow below the slide, both stacked in the
    // bottom-left corner. Asserted through computed position rather than by eye, because the
    // arrows are present and clickable either way: every other test here passed while it was wrong.
    itWrap("the carousel's arrows sit over the slide rather than under it", "carousel", "#default-carousel", async (_selection: ElementHandle) => {
        const geometry = await page.evaluate(`(() => {
            const carousel = document.querySelector("#default-carousel")
            const prev = carousel.querySelector(".vtd-carousel-nav-prev")
            const next = carousel.querySelector(".vtd-carousel-nav-next")
            const slide = carousel.querySelector(".vtd-carousel-slide-active")
            const box = (el) => { const b = el.getBoundingClientRect(); return {left: b.left, right: b.right, top: b.top, bottom: b.bottom} }
            return JSON.stringify({
                position: getComputedStyle(prev).position,
                prev: box(prev), next: box(next), slide: box(slide)
            })
        })()`)
        const g = JSON.parse(geometry as string)
        if (g.position != "absolute") {
            fail(`ERROR: the carousel arrows compute to position:${g.position} - .vtd-button has won the cascade again`)
        }
        // Over the slide vertically, and at opposite ends of it horizontally
        if (g.prev.top < g.slide.top || g.prev.bottom > g.slide.bottom) {
            fail(`ERROR: the previous arrow is outside the slide vertically: ${JSON.stringify(g)}`)
        }
        if (!(g.next.left > g.prev.right)) {
            fail(`ERROR: the arrows are not at opposite ends - prev right ${g.prev.right}, next left ${g.next.left}`)
        }
    })

})
