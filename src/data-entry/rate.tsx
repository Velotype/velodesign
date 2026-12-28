/** @jsxRuntime classic */
/** @jsx h */
import { h } from "../core/jsx.ts"
import {passthroughAttrsToElement} from "../core/velotype.ts"
import { pageLocale } from "../core/locale.ts"
import { mountStyles } from "../core/styles.ts"
import { Glyphs, glyphElement } from "../core/glyphs.ts"
import type { IdAttr, RenderableElements, FunctionComponent, StylePassthroughAttrs } from "../core/velotype.ts"

/**
 * Various types of `<Rate/>`s
 */
export type RateType = "primary" | "secondary" | "warning" | "danger"

/**
 * Attrs type for `<Rate/>` Component
 */
export type RateAttrsType = {
    /** `name` for the radio group backing this Rate (default: an auto-generated unique name) */
    name?: string
    /** Currently selected value */
    value?: number
    /** Number of stars (default: `5`) */
    count?: number
    /** What type of rate is this? (sets the filled-star color) (default: `"warning"`) */
    type?: RateType
    /** Is the rate control disabled? */
    disabled?: boolean
    /** onChange event handler, fired with the native radio `change` event */
    onChange?: (event: Event) => void
    /**
     * Builds the accessible label for one star, given its value and the total `count`
     * (e.g. `(value, count) => `${value} of ${count} stars``). No worded default - the library
     * doesn't assume a language; without this, each star is named by its number alone, in the
     * reader's own digits.
     */
    getStarLabel?: (starValue: number, count: number) => string
} & IdAttr & StylePassthroughAttrs

let areRateStylesMounted = false
let rateInstanceCounter = 0

/**
 * An interactable star rating, built on a group of visually-hidden native radio inputs -
 * the classic CSS `~` general-sibling-selector star-rating trick, so hover/checked
 * highlighting and keyboard selection all come from the browser for free, same trade-off
 * as `RadioButton`/`Checkbox` wrapping a hidden native input for their visual box.
 */
export const Rate: FunctionComponent<RateAttrsType> = function(attrs: RateAttrsType, _children: RenderableElements[]): HTMLSpanElement {
    if (!areRateStylesMounted) {
        areRateStylesMounted = true
        mountStyles(`
.vtd-rate{
display:inline-flex;
flex-direction:row-reverse;
}
.vtd-rate-input{position:absolute;opacity:0;height:0;width:0;margin:0;}
.vtd-rate-star{
display:inline-flex;
cursor:pointer;
font-size:1.5em;
line-height:1;
padding:0 0.05em;
color:var(--background-4);
transition:color 0.1s ease-in;
}
.vtd-rate-primary .vtd-rate-input:checked ~ .vtd-rate-star,
.vtd-rate-primary .vtd-rate-star:hover,
.vtd-rate-primary .vtd-rate-star:hover ~ .vtd-rate-star{color:var(--primary-6);}
.vtd-rate-secondary .vtd-rate-input:checked ~ .vtd-rate-star,
.vtd-rate-secondary .vtd-rate-star:hover,
.vtd-rate-secondary .vtd-rate-star:hover ~ .vtd-rate-star{color:var(--secondary-6);}
.vtd-rate-warning .vtd-rate-input:checked ~ .vtd-rate-star,
.vtd-rate-warning .vtd-rate-star:hover,
.vtd-rate-warning .vtd-rate-star:hover ~ .vtd-rate-star{color:var(--warning-6);}
.vtd-rate-danger .vtd-rate-input:checked ~ .vtd-rate-star,
.vtd-rate-danger .vtd-rate-star:hover,
.vtd-rate-danger .vtd-rate-star:hover ~ .vtd-rate-star{color:var(--accent-6);}
.vtd-rate-disabled .vtd-rate-star{cursor:not-allowed;}
.vtd-rate-input:focus-visible ~ .vtd-rate-star{outline:2px solid var(--primary-7);outline-offset:2px;}
`, "vtd/Rate")
    }

    const count = attrs.count || 5
    const name = attrs.name || `vtd-rate-${rateInstanceCounter++}`
    // Descending order in the DOM (paired with `flex-direction:row-reverse`) is what lets the
    // `~` general-sibling-selector highlight "this star and every one before it" visually.
    const starValues = Array.from({length: count}, (_, i) => count - i)

    const inputsAndLabels: RenderableElements[] = []
    for (const starValue of starValues) {
        const inputId = `${name}-${starValue}`
        inputsAndLabels.push(<input
            id={inputId}
            type="radio"
            class="vtd-rate-input"
            name={name}
            value={starValue}
            checked={attrs.value == starValue}
            disabled={attrs.disabled}
            onChange={attrs.onChange}/>)
        inputsAndLabels.push(<label class="vtd-rate-star" for={inputId} aria-label={attrs.getStarLabel?.(starValue, count) ?? starValue.toLocaleString(pageLocale())}>{glyphElement(Glyphs.star, 1.1)}</label>)
    }

    return passthroughAttrsToElement<HTMLSpanElement>(<span class={`vtd-rate vtd-rate-${attrs.type||"warning"}${attrs.disabled?" vtd-rate-disabled":""}`} role="radiogroup">
        {inputsAndLabels}
    </span>, attrs)
}
