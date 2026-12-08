// A small English `Intl` for the sandbox: what the apps' screens format (lists, dates and times, numbers and sizes,
// counts, how long ago, sorting, the first day of the week), in English only, with each English region's own way of
// writing a date, a time and a list (en-US, en-AU, en-GB, en-CA, en-IN; any other region is the world's, en-001).
// A language that isn't English falls back to the device's, or en-US. Time zones come from the host (`__intl`).
// Not here: compact numbers, calendars other than the Gregorian, eras, formatToParts, formatRange, Segmenter,
// DisplayNames and DurationFormat. An app that asks for one gets an error, never a different answer.
;(() => {
  const native = globalThis.__intl
  delete globalThis.__intl

  const unsupported = (what) => new RangeError(`${what} isn't supported by the sandbox's Intl.`)
  const options = (given) => (given === undefined ? Object.create(null) : Object(given))
  const option = (given, name, values, fallback) => {
    const value = given[name]
    if (value === undefined) return fallback
    const text = String(value)
    if (!values.includes(text)) throw new RangeError(`Value ${text} out of range for ${name} options property`)
    return text
  }
  const integer = (given, name, min, max, fallback) => {
    if (given[name] === undefined) return fallback
    const value = Number(given[name])
    if (Number.isNaN(value) || value < min || value > max) throw new RangeError(`${name} value is out of range.`)
    return Math.floor(value)
  }
  const refuse = (given, ...names) => {
    for (const name of names) if (given[name] !== undefined) throw unsupported(`The ${name} option`)
  }
  const pad = (value, length = 2) => String(value).padStart(length, "0")

  // Locales. A tag is canonical as BCP 47 writes it (`en-au` is `en-AU`); the region picks how English is written.
  const tagPattern = /^[a-z]{2,3}(-[a-z]{4})?(-([a-z]{2}|\d{3}))?(-([a-z0-9]{5,8}|\d[a-z0-9]{3}))*(-[a-wyz0-9](-[a-z0-9]{2,8})+)*$/i
  const canonical = (tag) => {
    tag = String(tag)
    if (!tagPattern.test(tag)) throw new RangeError(`Incorrect locale information provided: ${tag}`)
    const [base, ...extension] = tag.split(/-(?=[a-wyz0-9]-)/i)
    const [language, ...rest] = base.split("-")
    return [[language.toLowerCase(), ...rest.map((part) => (part.length === 4 ? part[0].toUpperCase() + part.slice(1).toLowerCase() : part.length === 2 ? part.toUpperCase() : part.toLowerCase()))].join("-"), ...extension.map((each) => each.toLowerCase())].join("-")
  }
  const canonicalList = (locales) => {
    if (locales === undefined) return []
    const list = typeof locales === "string" || locales instanceof Locale ? [locales] : [...Object(locales)]
    return [...new Set(list.map((tag) => canonical(typeof tag === "object" && tag !== null ? tag.toString() : tag)))]
  }
  const regionOf = (tag) => tag.split("-").slice(1, 3).find((part) => /^([A-Z]{2}|\d{3})$/.test(part))
  const english = (tag) => /^en(-|$)/.test(tag)
  const host = (() => {
    try {
      const tag = canonical(navigator.language)
      if (english(tag)) return tag
    } catch {
      // The device's language isn't a tag: it's English then.
    }
    return "en-US"
  })()
  const resolve = (locales) => {
    const locale = canonicalList(locales).find(english) ?? host
    return { locale, ...profile(regionOf(locale)) }
  }
  // What differs between English regions: a date's order, a clock's hours, am and pm, an Oxford comma, the weekdays' commas.
  const profile = (region) => ({
    region,
    us: region === undefined || region === "US" || region === "PH",
    dayFirst: !["US", "PH", "CA", undefined].includes(region),
    hour12: !["GB", "IE", "ZA"].includes(region),
    day: region === "CA" ? ["a.m.", "p.m."] : ["US", "PH", undefined].includes(region) ? ["AM", "PM"] : ["am", "pm"],
    grouping: region === "IN" ? [3, 2] : [3],
  })
  const supportedLocalesOf = (locales) => canonicalList(locales).filter(english)
  const named = (Class, name) => {
    Object.defineProperty(Class.prototype, Symbol.toStringTag, { value: name, configurable: true })
    Object.defineProperty(Class, "supportedLocalesOf", { value: supportedLocalesOf, writable: true, configurable: true })
    return Class
  }

  // Numbers, as the digits JavaScript prints for them (`1.005` is 1.005, not what its bits are), rounded half away from zero.
  const digitsOf = (value) => {
    if (typeof value === "bigint") return { negative: value < 0n, whole: String(value < 0n ? -value : value), fraction: "" }
    let text = String(Math.abs(value))
    const exponent = text.match(/e([+-]\d+)$/)
    if (exponent) {
      const [mantissa] = text.split("e")
      const [whole, fraction = ""] = mantissa.split(".")
      const shift = Number(exponent[1])
      const all = whole + fraction
      const point = whole.length + shift
      text = point <= 0 ? `0.${"0".repeat(-point)}${all}` : point >= all.length ? all + "0".repeat(point - all.length) : `${all.slice(0, point)}.${all.slice(point)}`
    }
    const [whole, fraction = ""] = text.split(".")
    return { negative: value < 0 || Object.is(value, -0), whole, fraction }
  }
  const stringDigits = (text) => {
    const [whole, fraction = ""] = text.split(".")
    return { negative: whole.startsWith("-"), whole: whole.replace(/^[+-]/, "").replace(/^0+(?=\d)/, "") || "0", fraction }
  }
  // `keep` fraction digits, or tens' places when it's negative.
  const rounded = ({ negative, whole, fraction }, keep) => {
    if (keep >= fraction.length) return { negative, whole, fraction }
    if (keep < 0) {
      const power = 10n ** BigInt(-keep)
      return { negative, whole: String(((BigInt(whole) + power / 2n) / power) * power), fraction: "" }
    }
    const up = fraction[keep] >= "5"
    let all = BigInt(whole + fraction.slice(0, keep))
    if (up) all += 1n
    const text = String(all).padStart(whole.length + keep, "0")
    return { negative, whole: text.slice(0, text.length - keep) || "0", fraction: text.slice(text.length - keep) }
  }
  const isZero = ({ whole, fraction }) => !/[1-9]/.test(whole + fraction)
  // `1,234,567`: a first group of `first` digits, then groups of `rest` (en-IN's `12,34,567`).
  const group = (whole, [first, rest = first]) => {
    if (whole.length <= first) return whole
    const parts = [whole.slice(-first)]
    let left = whole.slice(0, -first)
    while (left.length > rest) {
      parts.unshift(left.slice(-rest))
      left = left.slice(0, -rest)
    }
    return [left, ...parts].join(",")
  }

  class NumberFormat {
    #resolved
    #profile
    #format
    constructor(locales, given) {
      given = options(given)
      refuse(given, "compactDisplay", "roundingMode", "roundingPriority", "roundingIncrement", "trailingZeroDisplay", "numberingSystem")
      const { locale, ...rest } = resolve(locales)
      const style = option(given, "style", ["decimal", "percent", "currency", "unit"], "decimal")
      const currency = given.currency === undefined ? undefined : String(given.currency).toUpperCase()
      if (currency !== undefined && !/^[A-Z]{3}$/.test(currency)) throw new RangeError(`Invalid currency code : ${given.currency}`)
      if (style === "currency" && currency === undefined) throw new TypeError("Currency code is required with currency style.")
      if (given.notation !== undefined && given.notation !== "standard") throw unsupported(`The ${given.notation} notation`)
      const unit = option(given, "unit", Object.keys(unitNames), undefined)
      if (style === "unit" && unit === undefined) throw new TypeError("Unit is required with unit style.")
      const resolved = {
        locale,
        numberingSystem: "latn",
        style,
        ...(style === "unit" && { unit, unitDisplay: option(given, "unitDisplay", ["short", "narrow", "long"], "short") }),
        ...(style === "currency" && {
          currency,
          currencyDisplay: option(given, "currencyDisplay", ["symbol", "narrowSymbol", "code", "name"], "symbol"),
          currencySign: option(given, "currencySign", ["standard", "accounting"], "standard"),
        }),
        minimumIntegerDigits: integer(given, "minimumIntegerDigits", 1, 21, 1),
      }
      const significant = given.minimumSignificantDigits !== undefined || given.maximumSignificantDigits !== undefined
      if (significant) {
        const min = integer(given, "minimumSignificantDigits", 1, 21, 1)
        Object.assign(resolved, { minimumSignificantDigits: min, maximumSignificantDigits: integer(given, "maximumSignificantDigits", min, 21, 21) })
      } else {
        let min = integer(given, "minimumFractionDigits", 0, 100, undefined)
        let max = integer(given, "maximumFractionDigits", 0, 100, undefined)
        const fallback = style === "percent" ? 0 : style === "currency" ? currencyDigits(currency) : 3
        if (min === undefined) min = Math.min(style === "currency" ? fallback : 0, max ?? fallback)
        if (max === undefined) max = Math.max(fallback, min)
        if (min > max) throw new RangeError("maximumFractionDigits value is out of range.")
        Object.assign(resolved, { minimumFractionDigits: min, maximumFractionDigits: max })
      }
      let grouping = given.useGrouping === undefined ? "auto" : given.useGrouping === true || given.useGrouping === "always" ? "always" : given.useGrouping === "min2" ? "min2" : given.useGrouping === "auto" ? "auto" : false
      if (given.useGrouping === "false") grouping = "auto"
      resolved.useGrouping = grouping
      resolved.signDisplay = option(given, "signDisplay", ["auto", "never", "always", "exceptZero", "negative"], "auto")
      this.#resolved = resolved
      this.#profile = rest
    }
    get format() {
      return (this.#format ??= (value) => this.#text(typeof value === "bigint" ? value : typeof value === "string" && /^\s*[+-]?(\d+\.?\d*|\.\d+)\s*$/.test(value) ? value.trim() : Number(value)))
    }
    #text(value) {
      const r = this.#resolved
      if (typeof value === "number" && !Number.isFinite(value)) return Number.isNaN(value) ? "NaN" : `${value < 0 ? "-" : r.signDisplay === "always" ? "+" : ""}∞${r.style === "percent" ? "%" : ""}`
      let number = typeof value === "string" ? stringDigits(value) : digitsOf(value)
      if (r.style === "percent") {
        const all = number.whole + number.fraction.padEnd(2, "0")
        number = { negative: number.negative, whole: all.slice(0, number.whole.length + 2).replace(/^0+(?=\d)/, ""), fraction: all.slice(number.whole.length + 2) }
      }
      if (r.maximumSignificantDigits !== undefined) {
        const lead = /[1-9]/.test(number.whole) ? number.whole.replace(/^0+/, "").length : -(number.fraction.length - number.fraction.replace(/^0+/, "").length)
        number = rounded(number, r.maximumSignificantDigits - lead)
        number.fraction = number.fraction.replace(/0+$/, "")
        const shown = /[1-9]/.test(number.whole) ? number.whole.replace(/^0+/, "").length + number.fraction.length : number.fraction.replace(/^0+/, "").length
        number.fraction = number.fraction.padEnd(number.fraction.length + Math.max(0, r.minimumSignificantDigits - Math.max(shown, 1)), "0")
      } else {
        number = rounded(number, r.maximumFractionDigits)
        number.fraction = number.fraction.replace(/0+$/, "").padEnd(r.minimumFractionDigits, "0")
      }
      number.whole = number.whole.padStart(r.minimumIntegerDigits, "0")
      const zero = isZero(number)
      const sign = r.signDisplay === "never" ? "" : number.negative ? (zero && (r.signDisplay === "negative" || r.signDisplay === "exceptZero") ? "" : "-") : r.signDisplay === "always" || (r.signDisplay === "exceptZero" && !zero) ? "+" : ""
      const whole = r.useGrouping === false || (r.useGrouping === "min2" && number.whole.length < 5) ? number.whole : group(number.whole, this.#profile.grouping)
      const digits = number.fraction ? `${whole}.${number.fraction}` : whole
      if (r.style === "percent") return `${sign}${digits}%`
      if (r.style === "unit") return sign + unitText(digits, r, number.whole === "1" && !number.fraction, this.#profile.us)
      if (r.style === "currency") return currencyText(sign, digits, r, this.#profile.region, number.whole === "1" && !number.fraction)
      return sign + digits
    }
    resolvedOptions() {
      return { ...this.#resolved }
    }
  }
  named(NumberFormat, "Intl.NumberFormat")

  // Money, as English writes it: each currency's symbol (CLDR's `en`), a region's own dollar as plain `$` (A$ is `$` in
  // Australia), its name, its digits after the point, and accounting's brackets for a negative amount.
  const currencies = {
    USD: ["$", "$", "US dollar", "US dollars"],
    AUD: ["A$", "$", "Australian dollar", "Australian dollars"],
    NZD: ["NZ$", "$", "New Zealand dollar", "New Zealand dollars"],
    CAD: ["CA$", "$", "Canadian dollar", "Canadian dollars"],
    SGD: ["SGD", "$", "Singapore dollar", "Singapore dollars"],
    HKD: ["HK$", "$", "Hong Kong dollar", "Hong Kong dollars"],
    EUR: ["€", "€", "euro", "euros"],
    GBP: ["£", "£", "British pound", "British pounds"],
    JPY: ["¥", "¥", "Japanese yen", "Japanese yen"],
    CNY: ["CN¥", "¥", "Chinese yuan", "Chinese yuan"],
    INR: ["₹", "₹", "Indian rupee", "Indian rupees"],
    PHP: ["₱", "₱", "Philippine peso", "Philippine pesos"],
    ZAR: ["ZAR", "R", "South African rand", "South African rand"],
  }
  const localCurrency = { US: "USD", AU: "AUD", NZ: "NZD", CA: "CAD", SG: "SGD", HK: "HKD", GB: "GBP", IN: "INR", PH: "PHP", ZA: "ZAR", IE: "EUR" }
  const currencyDigits = (code) => (["JPY", "KRW", "VND", "CLP", "ISK"].includes(code) ? 0 : 2)
  const currencyText = (sign, digits, r, region, one) => {
    const known = currencies[r.currency]
    const accounting = r.currencySign === "accounting" && sign === "-"
    const signed = (text) => (accounting ? `(${text})` : sign + text)
    if (r.currencyDisplay === "name") return `${sign}${digits} ${known ? known[one ? 2 : 3] : r.currency}`
    if (r.currencyDisplay === "code") return signed(`${r.currency}\u00a0${digits}`)
    const local = localCurrency[region ?? "US"] === r.currency
    // Australia writes another country's money by its code (USD 5.00); English outside the US says US$ and JP¥.
    const world = region === undefined || region === "US" || region === "IN" ? known?.[0] : region === "AU" ? r.currency : ({ USD: "US$", JPY: "JP¥" })[r.currency] ?? known?.[0]
    const symbol = !known ? r.currency : r.currencyDisplay === "narrowSymbol" || local ? known[1] : world
    return signed(/^[A-Z]{3}$/.test(symbol) ? `${symbol}\u00a0${digits}` : symbol + digits)
  }

  // How English writes each unit: long (singular, plural), short (singular, plural in the US, in the world), narrow.
  const unitNames = {
    byte: ["byte", "bytes", "byte", "byte", "byte", "B"],
    kilobyte: ["kilobyte", "kilobytes", "kB", "kB", "kB", "kB"],
    megabyte: ["megabyte", "megabytes", "MB", "MB", "MB", "MB"],
    gigabyte: ["gigabyte", "gigabytes", "GB", "GB", "GB", "GB"],
    terabyte: ["terabyte", "terabytes", "TB", "TB", "TB", "TB"],
    petabyte: ["petabyte", "petabytes", "PB", "PB", "PB", "PB"],
    millisecond: ["millisecond", "milliseconds", "ms", "ms", "ms", "ms"],
    second: ["second", "seconds", "sec", "sec", "secs", "s"],
    minute: ["minute", "minutes", "min", "min", "mins", "m"],
    hour: ["hour", "hours", "hr", "hr", "hrs", "h"],
    day: ["day", "days", "day", "days", "days", "d"],
    week: ["week", "weeks", "wk", "wks", "wks", "w"],
    month: ["month", "months", "mth", "mths", "mths", "m"],
    year: ["year", "years", "yr", "yrs", "yrs", "y"],
    percent: ["percent", "percent", "%", "%", "%", "%"],
  }
  const unitText = (digits, { unit, unitDisplay }, one, us) => {
    const [singular, plural, shortOne, shortUs, shortWorld, narrow] = unitNames[unit]
    if (unitDisplay === "long") return `${digits} ${unit === "percent" && !us ? "per cent" : one ? singular : plural}`
    if (unitDisplay === "narrow") return `${digits}${narrow}`
    const short = one ? shortOne : us ? shortUs : shortWorld
    return unit === "percent" ? `${digits}%` : `${digits} ${short}`
  }

  const monthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"]
  const weekdayNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]
  // A month's short name: `Sept` outside the US and Canada, and Australia writes `June` and `July` beside a day or year.
  const shortMonth = (month, { us, region }, alone) => {
    if (month === 8 && !us && region !== "CA") return "Sept"
    return region === "AU" && !alone && (month === 5 || month === 6) ? monthNames[month] : monthNames[month].slice(0, 3)
  }
  const styles = ["full", "long", "medium", "short"]
  const fieldValues = {
    weekday: ["narrow", "short", "long"],
    year: ["2-digit", "numeric"],
    month: ["2-digit", "numeric", "narrow", "short", "long"],
    day: ["2-digit", "numeric"],
    hour: ["2-digit", "numeric"],
    minute: ["2-digit", "numeric"],
    second: ["2-digit", "numeric"],
  }
  // What each date and time style shows.
  const dateStyles = {
    full: { weekday: "long", year: "numeric", month: "long", day: "numeric" },
    long: { year: "numeric", month: "long", day: "numeric" },
    medium: { year: "numeric", month: "short", day: "numeric" },
    short: { year: "2-digit", month: "numeric", day: "numeric" },
  }
  const timeStyles = {
    full: { hour: "numeric", minute: "2-digit", second: "2-digit", timeZoneName: "long" },
    long: { hour: "numeric", minute: "2-digit", second: "2-digit", timeZoneName: "short" },
    medium: { hour: "numeric", minute: "2-digit", second: "2-digit" },
    short: { hour: "numeric", minute: "2-digit" },
  }

  class DateTimeFormat {
    #resolved
    #fields
    #style
    #profile
    #format
    constructor(locales, given, required = "any", defaults = "date") {
      given = options(given)
      refuse(given, "calendar", "numberingSystem", "era", "dayPeriod", "fractionalSecondDigits")
      const { locale, ...rest } = resolve(locales)
      let timeZone = given.timeZone === undefined ? native.hostTimeZone : native.zone(String(given.timeZone))
      const chosen = {}
      for (const [name, values] of Object.entries(fieldValues)) {
        const value = option(given, name, values, undefined)
        if (value !== undefined) chosen[name] = value
      }
      const timeZoneName = option(given, "timeZoneName", ["short", "long"], undefined)
      if (timeZoneName) chosen.timeZoneName = timeZoneName
      const dateStyle = option(given, "dateStyle", styles, undefined)
      const timeStyle = option(given, "timeStyle", styles, undefined)
      if ((dateStyle || timeStyle) && Object.keys(chosen).length) throw new TypeError("Can't set option dateStyle or timeStyle with other date and time options")
      if (required === "date" && timeStyle && !dateStyle) throw new TypeError("Invalid option : timeStyle")
      if (required === "time" && dateStyle && !timeStyle) throw new TypeError("Invalid option : dateStyle")
      if (!dateStyle && !timeStyle) {
        const dates = ["weekday", "year", "month", "day"].some((name) => name in chosen)
        const times = ["hour", "minute", "second"].some((name) => name in chosen)
        const need = required === "date" ? !dates : required === "time" ? !times : !dates && !times
        if (need && (defaults === "date" || defaults === "all")) Object.assign(chosen, { year: "numeric", month: "numeric", day: "numeric" })
        if (need && (defaults === "time" || defaults === "all")) Object.assign(chosen, { hour: "numeric", minute: "numeric", second: "numeric" })
      }
      let hour12 = rest.hour12
      const cycle = option(given, "hourCycle", ["h11", "h12", "h23", "h24"], undefined)
      if (cycle) hour12 = cycle === "h11" || cycle === "h12"
      if (given.hour12 !== undefined) hour12 = Boolean(given.hour12)
      this.#profile = { ...rest, hour12 }
      this.#fields = { date: dateStyle ? dateStyles[dateStyle] : chosen, time: timeStyle ? timeStyles[timeStyle] : chosen }
      this.#style = { dateStyle, timeStyle }
      const hours = chosen.hour !== undefined || timeStyle !== undefined
      this.#resolved = {
        locale,
        calendar: "gregory",
        numberingSystem: "latn",
        timeZone,
        ...(hours && { hourCycle: hour12 ? "h12" : "h23", hour12 }),
        ...chosen,
        ...(dateStyle && { dateStyle }),
        ...(timeStyle && { timeStyle }),
      }
    }
    get format() {
      return (this.#format ??= (date) => {
        const time = date === undefined ? Date.now() : Number(date)
        if (!Number.isFinite(time) || Math.abs(time) > 8.64e15) throw new RangeError("Invalid time value")
        return this.#text(time)
      })
    }
    #text(time) {
      const { timeZone } = this.#resolved
      const offset = native.offset(timeZone, time)
      const at = new Date(time + offset * 1000)
      const day = { year: at.getUTCFullYear(), month: at.getUTCMonth(), date: at.getUTCDate(), weekday: at.getUTCDay(), hour: at.getUTCHours(), minute: at.getUTCMinutes(), second: at.getUTCSeconds(), offset }
      const { dateStyle, timeStyle } = this.#style
      const date = this.#date(this.#fields.date, day, dateStyle)
      const clock = this.#time(this.#fields.time, day, timeZone)
      if (!date || !clock) return date || clock
      // A weekday beside a time has no comma (`Tue 10 PM`), a date does.
      return `${date}${this.#fields.date.month || this.#fields.date.day || this.#fields.date.year ? (dateStyle === "full" || dateStyle === "long" ? " at " : ", ") : " "}${clock}`
    }
    #date(f, d, style) {
      const p = this.#profile
      if (!["weekday", "year", "month", "day"].some((name) => f[name])) return ""
      const year = f.year && (f.year === "2-digit" && !(style === "short" && p.region === "GB") ? pad(d.year % 100) : String(d.year))
      const weekday = f.weekday && (f.weekday === "narrow" ? weekdayNames[d.weekday][0] : f.weekday === "short" ? weekdayNames[d.weekday].slice(0, 3) : weekdayNames[d.weekday])
      const text = f.month === "short" || f.month === "long" || f.month === "narrow"
      const dayOfMonth = f.day && (f.day === "2-digit" ? pad(d.date) : String(d.date))
      if (text) {
        const month = f.month === "narrow" ? monthNames[d.month][0] : f.month === "short" ? shortMonth(d.month, p, !f.day && !f.year) : monthNames[d.month]
        // A weekday's comma: the US and most of the world write one; Australia and Ireland leave it out before a long month,
        // and Britain before a date with no year.
        const comma = p.region === "AU" || p.region === "IE" ? f.month !== "short" ? "" : "," : p.region === "GB" && !f.year ? "" : ","
        const before = weekday ? `${weekday}${comma} ` : ""
        if (p.dayFirst) return `${before}${[dayOfMonth, month, year].filter(Boolean).join(" ")}`
        return `${before}${month}${dayOfMonth ? ` ${dayOfMonth}` : ""}${year ? `${dayOfMonth ? "," : ""} ${year}` : ""}`
      }
      if (!f.month && !f.day && !year) return weekday
      const before = weekday ? `${weekday}, ` : ""
      if (!f.month) return `${before}${[dayOfMonth, year].filter(Boolean).join(" ")}`
      // Numeric, as the region writes it: month first in the US, day first in most of the world, the year first in Canada.
      // (The short style: `1/7/25` in Australia, `01/07/25` in India, `01/07/2025` in Britain and `25-7-1` in Canada.)
      const pads = p.region === "CA" ? style !== "short" : p.dayFirst && (style !== "short" || p.region === "GB" || p.region === "IN")
      const month = pads || f.month === "2-digit" ? pad(d.month + 1) : String(d.month + 1)
      const days = dayOfMonth && (pads ? pad(d.date) : dayOfMonth)
      const parts = p.region === "CA" ? [year, month, days] : p.dayFirst ? [days, month, year] : [month, days, year]
      return before + parts.filter(Boolean).join(p.region === "CA" ? "-" : "/")
    }
    #time(f, d, zone) {
      if (!f.hour && !f.minute && !f.second) return ""
      const p = this.#profile
      const hour12 = p.hour12
      const clock = hour12 ? d.hour % 12 || 12 : d.hour
      const parts = []
      if (f.hour) parts.push(f.hour === "2-digit" || !hour12 ? pad(clock) : String(clock))
      if (f.minute) parts.push(f.hour || f.second || f.minute === "2-digit" ? pad(d.minute) : String(d.minute))
      if (f.second) parts.push(f.minute || f.second === "2-digit" ? pad(d.second) : String(d.second))
      let text = parts.join(":")
      if (f.hour && hour12) text += `\u202f${p.day[d.hour < 12 ? 0 : 1]}`
      if (f.timeZoneName) {
        const long = f.timeZoneName === "long"
        const minutes = Math.abs(d.offset) / 60
        text += ` ${zone === "UTC" ? (long ? "Coordinated Universal Time" : "UTC") : d.offset === 0 ? "GMT" : `GMT${d.offset < 0 ? "-" : "+"}${Math.floor(minutes / 60)}${minutes % 60 || long ? `:${pad(minutes % 60)}` : ""}`}`
      }
      return text
    }
    resolvedOptions() {
      return { ...this.#resolved }
    }
  }
  named(DateTimeFormat, "Intl.DateTimeFormat")

  class PluralRules {
    #type
    #locale
    constructor(locales, given) {
      given = options(given)
      this.#type = option(given, "type", ["cardinal", "ordinal"], "cardinal")
      this.#locale = resolve(locales).locale
    }
    select(value) {
      value = Number(value)
      if (!Number.isFinite(value)) return "other"
      // English's rules read the number as it's written, to 3 fraction digits.
      const number = rounded(digitsOf(value), 3)
      const written = number.fraction.replace(/0+$/, "")
      if (this.#type === "cardinal") return number.whole === "1" && !written ? "one" : "other"
      if (written) return "other"
      const last = Number(number.whole.slice(-1))
      const tens = Number(number.whole.slice(-2))
      return tens >= 11 && tens <= 13 ? "other" : last === 1 ? "one" : last === 2 ? "two" : last === 3 ? "few" : "other"
    }
    resolvedOptions() {
      return { locale: this.#locale, type: this.#type, minimumIntegerDigits: 1, minimumFractionDigits: 0, maximumFractionDigits: 3, pluralCategories: this.#type === "cardinal" ? ["one", "other"] : ["few", "one", "two", "other"] }
    }
  }
  named(PluralRules, "Intl.PluralRules")

  // How English says how long ago: each unit's short name, its narrow one in the US (`5m ago`), and the words `auto` says
  // for this unit, now, last and next.
  const relativeUnits = {
    second: ["sec", "s", "now"],
    minute: ["min", "m", "this minute"],
    hour: ["hr", "h", "this hour"],
    day: ["day", "d", "today", "yesterday", "tomorrow"],
    week: ["wk", "w", "this week", "last week", "next week"],
    month: ["mo", "mo", "this month", "last month", "next month"],
    quarter: ["qtr", "q", "this quarter", "last quarter", "next quarter"],
    year: ["yr", "y", "this year", "last year", "next year"],
  }
  class RelativeTimeFormat {
    #resolved
    #profile
    constructor(locales, given) {
      given = options(given)
      refuse(given, "numberingSystem")
      const { locale, ...rest } = resolve(locales)
      this.#profile = rest
      this.#resolved = { locale, style: option(given, "style", ["long", "short", "narrow"], "long"), numeric: option(given, "numeric", ["always", "auto"], "always"), numberingSystem: "latn" }
    }
    format(value, unit) {
      value = Number(value)
      if (!Number.isFinite(value)) throw new RangeError("Invalid number value")
      const name = String(unit).replace(/s$/, "")
      const [short, narrow, ...words] = relativeUnits[name] ?? []
      if (!short) throw new RangeError(`Invalid unit argument for format() '${unit}'`)
      const { style, numeric } = this.#resolved
      const { us, region } = this.#profile
      const abbreviated = style !== "long"
      const word = numeric === "auto" && Math.abs(value) <= 1 && Number.isInteger(value) ? [words[1], words[0], words[2]][Math.sign(value) + 1] : undefined
      if (word !== undefined) {
        // The US writes `last mo.` and the world `last mo`, and a quarter is always `last qtr.`.
        return abbreviated && name !== "second" && name !== "day" && name !== "hour" && name !== "minute" ? word.replace(name, short) + (us || name === "quarter" ? "." : "") : word
      }
      const count = new NumberFormat("en-US").format(Math.abs(value))
      const one = Math.abs(value) === 1
      let phrase
      if (!abbreviated) phrase = `${count} ${name}${one ? "" : "s"}`
      else if (us && style === "narrow") phrase = `${count}${narrow}`
      // The US writes `5 min.` and the world `5 min`; Australia and Canada pluralise it (`5 mins`, Australia's `5 mo` aside), and
      // everyone but the US says `days`.
      else if (us) phrase = `${count} ${short}${name === "day" || name === "quarter" ? (one ? "" : "s") : ""}${name === "day" ? "" : "."}`
      else phrase = `${count} ${short}${one ? "" : name === "day" || (region === "AU" && name !== "month") || region === "CA" ? "s" : ""}`
      return value < 0 || Object.is(value, -0) ? `${phrase} ago` : `in ${phrase}`
    }
    resolvedOptions() {
      return { ...this.#resolved }
    }
  }
  named(RelativeTimeFormat, "Intl.RelativeTimeFormat")

  class ListFormat {
    #resolved
    #profile
    constructor(locales, given) {
      given = options(given)
      const { locale, ...rest } = resolve(locales)
      this.#profile = rest
      this.#resolved = { locale, type: option(given, "type", ["conjunction", "disjunction", "unit"], "conjunction"), style: option(given, "style", ["long", "short", "narrow"], "long") }
    }
    format(list) {
      const items = []
      for (const item of list ?? []) {
        if (typeof item !== "string") throw new TypeError(`Iterable yielded ${String(item)} which is not a string`)
        items.push(item)
      }
      const { type, style } = this.#resolved
      const word = type === "conjunction" ? (style === "long" || (style === "short" && !this.#profile.us) ? "and" : style === "short" ? "&" : "") : type === "disjunction" ? "or" : ""
      // `a, b, and c` in the US, `a, b and c` elsewhere; units are `a, b, c`, narrow `a b c`.
      const separator = type === "unit" && style === "narrow" ? " " : ", "
      const join = word ? ` ${word} ` : separator
      if (items.length < 3) return items.join(word ? join : separator)
      const last = items.length - 1
      const comma = word && this.#profile.us ? "," : ""
      return `${items.slice(0, last).join(separator)}${word ? `${comma} ${word} ` : separator}${items[last]}`
    }
    resolvedOptions() {
      return { ...this.#resolved }
    }
  }
  named(ListFormat, "Intl.ListFormat")

  // Collation, as English sorts (the Unicode collation's root order): a letter's base first (`e` and `é` and `E` are
  // the same), then its accents, then its case with lowercase first; spaces, then punctuation, symbols and digits, then letters.
  const punctuation = "_-,;:!?.'\"()[]{}@*/\\&#%"
  const symbols = "`^+<=>|~"
  // Letters that aren't a base letter and a mark, which the Unicode collation sorts as one with a stroke or as two.
  const stroked = { đ: "d", ð: "d", ħ: "h", ł: "l", ø: "o", ß: "ss", æ: "ae", œ: "oe" }
  const mark = /[\u0300-\u036f]/
  class Collator {
    #resolved
    #numeric
    #keys = new Map()
    #compare
    constructor(locales, given) {
      given = options(given)
      refuse(given, "collation", "ignorePunctuation", "caseFirst")
      const { locale } = resolve(locales)
      this.#numeric = Boolean(given.numeric)
      this.#resolved = {
        locale,
        usage: option(given, "usage", ["sort", "search"], "sort"),
        sensitivity: option(given, "sensitivity", ["base", "accent", "case", "variant"], "variant"),
        ignorePunctuation: false,
        collation: "default",
        numeric: this.#numeric,
        caseFirst: "false",
      }
    }
    // A text's keys, one entry per character: its kind and base, its accents and its case.
    #key(text) {
      let key = this.#keys.get(text)
      if (key) return key
      const tokens = []
      const accents = []
      const cases = []
      for (const original of text) {
        // A character that decomposes by compatibility (`ﬁ`, `ℓ`) or expands (`ß`) is its letters, a little different.
        const decomposed = original.normalize("NFKD")
        const variant = decomposed !== original.normalize("NFD")
        for (const char of decomposed) {
          if (mark.test(char)) {
            accents[accents.length - 1] = (accents[accents.length - 1] ?? "") + char
            continue
          }
          const lower = char.toLowerCase()
          const base = stroked[lower] ?? lower
          for (const each of base) {
            const kind = /\s/.test(each) ? 0 : punctuation.includes(each) ? 1 : /\p{Sc}/u.test(each) ? 2.5 : /\d/.test(each) ? 3 : /\p{L}/u.test(each) ? 4 : 2
            const last = tokens[tokens.length - 1]
            if (this.#numeric && kind === 3 && last?.[0] === 3) {
              last[1] = last[1] * 10 + Number(each)
              continue
            }
            tokens.push([kind, kind === 1 ? punctuation.indexOf(each) : kind === 3 ? Number(each) : kind === 2 && symbols.includes(each) ? symbols.indexOf(each) : each.codePointAt(0)])
            accents.push(stroked[lower] && base.length === 1 ? "\u0338" : "")
            cases.push(char !== lower ? 1 : variant || base.length > 1 ? 2 : 0)
          }
        }
      }
      key = { tokens, accents, cases }
      if (this.#keys.size > 4096) this.#keys.clear()
      this.#keys.set(text, key)
      return key
    }
    get compare() {
      return (this.#compare ??= (a, b) => {
        const [x, y] = [this.#key(String(a)), this.#key(String(b))]
        const length = Math.min(x.tokens.length, y.tokens.length)
        for (let at = 0; at < length; at++) {
          const order = x.tokens[at][0] - y.tokens[at][0] || x.tokens[at][1] - y.tokens[at][1]
          if (order) return Math.sign(order)
        }
        if (x.tokens.length !== y.tokens.length) return x.tokens.length < y.tokens.length ? -1 : 1
        const { sensitivity } = this.#resolved
        if (sensitivity === "accent" || sensitivity === "variant") {
          for (let at = 0; at < length; at++) if (x.accents[at] !== y.accents[at]) return x.accents[at] < y.accents[at] ? -1 : 1
        }
        if (sensitivity === "case" || sensitivity === "variant") {
          for (let at = 0; at < length; at++) if (x.cases[at] !== y.cases[at]) return x.cases[at] < y.cases[at] ? -1 : 1
        }
        return 0
      })
    }
    resolvedOptions() {
      return { ...this.#resolved }
    }
  }
  named(Collator, "Intl.Collator")

  const sundayFirst = new Set("AG AS BD BR BS BT BW BZ CA CO DM DO ET GT GU HK HN ID IL IN JM JP KE KH KR LA MH MM MO MT MX MZ NI NP PA PE PH PK PR PT PY SA SG SV TH TT TW UM US VE VI WS YE ZA ZW".split(" "))
  class Locale {
    #tag
    constructor(tag, given) {
      if (typeof tag !== "string" && !(tag instanceof Locale)) throw new TypeError("First argument to Intl.Locale constructor can't be empty or missing")
      refuse(options(given), "language", "script", "region", "calendar", "collation", "hourCycle", "caseFirst", "numeric", "numberingSystem")
      this.#tag = canonical(String(tag))
    }
    get baseName() { return this.#tag }
    get language() { return this.#tag.split("-")[0] }
    get script() { return this.#tag.split("-").find((part, at) => at > 0 && part.length === 4) }
    get region() { return regionOf(this.#tag) }
    // As ECMA-402's `getWeekInfo()`, but for the first day (1 Monday to 7 Sunday) and the weekend.
    getWeekInfo() {
      const region = this.region
      return { firstDay: region === undefined || sundayFirst.has(region) ? 7 : 1, weekend: region === "IN" ? [7] : [6, 7] }
    }
    toString() { return this.#tag }
    toJSON() { return this.#tag }
  }
  Object.defineProperty(Locale.prototype, Symbol.toStringTag, { value: "Intl.Locale", configurable: true })

  // What ECMA-402 lets be called as a function too, as the first edition's could be.
  const callable = (Class) => new Proxy(Class, { apply: (target, _, args) => new target(...args) })
  const Intl = {
    getCanonicalLocales: (locales) => canonicalList(locales),
    Collator: callable(Collator),
    DateTimeFormat: callable(DateTimeFormat),
    ListFormat,
    Locale,
    NumberFormat: callable(NumberFormat),
    PluralRules,
    RelativeTimeFormat,
  }
  Object.defineProperty(Intl, Symbol.toStringTag, { value: "Intl", configurable: true })
  for (const name of Object.keys(Intl)) Object.defineProperty(Intl, name, { enumerable: false })
  Object.defineProperty(globalThis, "Intl", { value: Intl, writable: true, configurable: true })

  // The language-sensitive methods of the language's own objects, as ECMA-402 has them, each formatter made once for
  // the locales and options it's called with, of the last few hundred that are plain data.
  const made = new Map()
  const formatter = (Class, locales, given, ...rest) => {
    let key
    try {
      key = JSON.stringify([Class.name, rest, locales, given])
    } catch {
      return new Class(locales, given, ...rest)
    }
    let each = made.get(key)
    if (!each) {
      each = new Class(locales, given, ...rest)
      if (made.size >= 256) made.delete(made.keys().next().value)
      made.set(key, each)
    }
    return each
  }
  const method = (prototype, name, value) => Object.defineProperty(prototype, name, { value, writable: true, configurable: true })
  const invalid = (date) => (Number.isNaN(Date.prototype.getTime.call(date)) ? "Invalid Date" : undefined)
  method(Date.prototype, "toLocaleString", function toLocaleString(locales, given) {
    return invalid(this) ?? formatter(DateTimeFormat, locales, given, "any", "all").format(this)
  })
  method(Date.prototype, "toLocaleDateString", function toLocaleDateString(locales, given) {
    return invalid(this) ?? formatter(DateTimeFormat, locales, given, "date", "date").format(this)
  })
  method(Date.prototype, "toLocaleTimeString", function toLocaleTimeString(locales, given) {
    return invalid(this) ?? formatter(DateTimeFormat, locales, given, "time", "time").format(this)
  })
  method(Number.prototype, "toLocaleString", function toLocaleString(locales, given) {
    return formatter(NumberFormat, locales, given).format(Number.prototype.valueOf.call(this))
  })
  method(BigInt.prototype, "toLocaleString", function toLocaleString(locales, given) {
    return formatter(NumberFormat, locales, given).format(BigInt.prototype.valueOf.call(this))
  })
  method(String.prototype, "localeCompare", function localeCompare(that, locales, given) {
    if (this == null) throw new TypeError("String.prototype.localeCompare called on null or undefined")
    return formatter(Collator, locales, given).compare(String(this), String(that))
  })
  method(Array.prototype, "toLocaleString", function toLocaleString(locales, given) {
    return Array.from(this, (item) => (item == null ? "" : item.toLocaleString(locales, given))).join(",")
  })
})()
