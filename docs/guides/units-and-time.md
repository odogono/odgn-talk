# Units, Quantities and Time

> This is an informative guide to NorthTalk's exact numbers, Units and Quantities, Civil Dates, Instants, Calendar Units, Zone Rules and Musical Units. The rules are in [the spec](../../spec/03-values.md#quantities) and [chapter 7](../../spec/07-libraries-and-the-standard-library.md#dates), and where the two disagree, the spec wins. Capitalised terms are defined in the [glossary](../../GLOSSARY.md). Each `talk` block with `-->` lines is run through `bun run northtalk` in CI; blocks without `-->` show Scripts that rely on Host-supplied Grants or peer Scripts.

NorthTalk has one number type — an exact 34-digit decimal, with no binary floating-point drift, `NaN` or `Infinity` — and first-class **Quantities** that keep their Units as part of the value so incompatible measurements can never be added by mistake.

## Exact decimals and Quantities

A numeric literal followed by a Unit from the fixed Unit Catalogue makes a **Quantity** (`5 kg`, `250 ms`, `100 EUR`). Plain numbers and Quantities are distinct values: `5 kg = 5` is `false`, and `5 kg + 3` or `5 kg + 2 m` raises an error.

When you add, subtract or multiply compatible Quantities, **the left operand's Unit wins**:

```talk
say 0.1 + 0.2
--> 0.3
say 5 kg + 250 g
--> 5.250 kg
say (500 mi / 4 hr) as km/hr
--> 201.168 km/hr
say 4 yd / 2 ft
--> 6
say 100 EUR * 1.1 USD/EUR
--> 110.0 USD
```

Key rules for Units:

- **Compound Units have no spaces:** `9.81 m/s^2` is a Unit, while `500 mi / 4 hr` (spaced `/`) divides two Quantities.
- **Explicit attachment and conversion:** `3 as kg` attaches a Unit to a plain number; `speed as km/hr` converts between compatible Units; `magnitude(5 kg)` strips the Unit back to `5`.
- **Temperatures are differences:** `9 degF as degC` gives `5 degC`. For absolute scale points (like 20 °C to 68 °F), use `celsiusToFahrenheit` / `fahrenheitToCelsius` from the `units` Library.
- **Currency and rates:** each currency (`GBP`, `USD`, `EUR`, …) is its own Unit Kind. Exchange rates are ordinary Compound Quantities (`1.1 USD/EUR`), never built-in tables.
- **Frequency and pitch intervals:** `Hz` / `kHz` (dimension `1/s`) and `cent` / `semitone` / `octave` (pitch interval) are in the Unit Catalogue:

```talk
say 1 kHz + 500 Hz
--> 1.5 kHz
say 1 octave as semitone + 7 semitones
--> 19 semitones
```

## Civil Dates, Instants and Calendar Units

NorthTalk separates two kinds of time value so time-zone bugs cannot sneak in silently:

- A **Civil Date** is a wall-clock calendar date (`2026-09-27`) or date-time (`2026-09-27T14:30:00`) with **no time zone**.
- An **Instant** is an exact point on the UTC timeline (microsecond precision), such as the answer from `ask clock for now`.

Exact duration Units (`ms`, `s`, `min`, `hr`, `day`, `week`) convert freely among themselves (`90 min + 1 day` = `1530 min`). **Calendar Units** (`month`, `year`) have no fixed length, so `1 month + 1 day` is an error — they apply directly to Civil Dates instead:

```talk
use makeDate, formatDate from date

on start args
  put makeDate(2026, 9, 27) into launch
  say launch + 1 month
  --> 2026-10-27
  say formatDate(launch, "${day:2}/${month:2}/${year}")
  --> 27/09/2026
  say weekday(launch)
  --> 7
end start
```

Built-in date functions (`year`, `month`, `day`, `weekday`, `isoWeek`, `hour`, `minute`, `second`, `microsecond`) take a **Civil Date** (calling them on an Instant raises `wrong kind`; calling time fields on a date-only Civil Date raises `out of domain`).

## Converting between Instants and Civil Dates

Converting an Instant to a Civil Date (or back) requires either:

1. **A fixed UTC offset** via the Built-ins `toCivil(instant, offset)` and `toInstant(civil, offset)` (e.g. `0 s` for UTC, `1 hr` for UTC+1).
2. **The `calendar` Capability** (`ask calendar for today`, `ask calendar to toCivil instant`) when you want the Host's live time-zone database.
3. **Zone Rules** — a plain map `{zone, until, changes}` holding a named zone's UTC offset transitions over a time window, usually built by the Host (`zoneRules` in TS, `ZoneRules` in Go). Because `toCivil` and `toInstant` are Built-ins, Zone Rules let you evaluate local time purely — including inside `where` Guards, with no Grant required:

```talk
put "2026-03-01T00:00:00Z" as instant into winStart
put "2026-03-29T01:00:00Z" as instant into springForward
put "2026-06-01T00:00:00Z" as instant into winEnd
put {
  zone: "Europe/London",
  until: winEnd,
  changes: [
    {at: winStart, offset: 0 s},
    {at: springForward, offset: 1 hr}
  ]
} into london

put "2026-03-29T01:30:00Z" as instant into afterChange
say toCivil(afterChange, london)
--> 2026-03-29T02:30:00
```

Zone Rules never extrapolate outside `[first change, until)` — an Instant or Civil Date outside the window raises `out of range` rather than guessing an offset. For ambiguous or skipped wall-clock times across a DST change, `toInstant(c, rules, disambiguation)` accepts `"compatible"` (default), `"earlier"`, `"later"` or `"reject"` (which raises `ambiguous time`).

## Musical Units (`bar` and `beat`)

For musical Hosts with a Transport (such as Folio), the Unit Catalogue includes two **Musical Units**: `bar`/`bars` and `beat`/`beats`. Like Calendar Units, they sit outside exact time — `1 bar + 500 ms` and `1 bar + 2 beats` are errors, and they never appear in Compound Units.

Only plain `wait` accepts them: `wait 4 bars` suspends until the 4th bar line on the Host's Transport, staying locked to the grid even if the tempo changes during the wait:

```talk
on verse
  loop "bd [hh hh] sd hh" on drums
  wait 4 bars
  loop "bd hh sd hh, - - - cp" on drums
end verse
```

Timeout Blocks, `maxWait` and non-transport Hosts still use exact duration Quantities (`ms`, `s`, `min`, …). Calling `wait 4 bars` on a Host without a Transport raises an error stating it keeps no musical time.

## Further reading

- [Quantities](../../spec/03-values.md#quantities), [Dates](../../spec/07-libraries-and-the-standard-library.md#dates), [Zone Rules](../../spec/07-libraries-and-the-standard-library.md#zone-rules) and [`wait` in Musical Units](../../spec/05-handlers-messages-and-scheduling.md#wait-in-musical-units) in the Specification.
- [ADR 0002](../adr/0002-single-decimal-number-type.md), [ADR 0022](../adr/0022-compound-units-convert-into-the-left-operands-units.md), [ADR 0023](../adr/0023-named-time-zones-come-from-a-standard-capability.md), [ADR 0166](../adr/0166-scripts-wait-in-musical-units-counted-on-the-hosts-transport.md) and [ADR 0179](../adr/0179-zone-rules-are-plain-values-that-let-built-ins-convert-in-a-named-zone.md).
- [`date` Library](../stdlib/libraries/date.md), [`units` Library](../stdlib/libraries/units.md) and [`calendar` Capability](../stdlib/capabilities/calendar.md) reference pages.
