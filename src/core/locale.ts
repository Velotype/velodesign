let read: {lang: string, locale: string | undefined} | undefined

/**
 * The locale to write dates, times and numbers in: the language the page declares (`<html lang>`),
 * so they match the words around them. Where the reader's browser lists a regional form of that
 * language, that one: an `en` page writes 27 December for a reader set to `en-GB`. A page that
 * declares no language, or not a valid one, gets the browser's own (`undefined`, as `Intl` takes it).
 */
export function pageLocale(): string | undefined {
    const lang = document.documentElement.lang
    if (read?.lang !== lang) {read = {lang, locale: resolve(lang)}}
    return read.locale
}

function resolve(lang: string): string | undefined {
    if (!lang) {return undefined}
    const regional = navigator.languages.find(l => l.toLowerCase().split("-")[0] === lang.toLowerCase())
    try {
        return Intl.getCanonicalLocales(regional ?? lang)[0]
    } catch {
        return undefined
    }
}
