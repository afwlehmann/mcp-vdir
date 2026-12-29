# mcp-vdir

An MCP server that lets an assistant read, create and change events in your local iCalendar (`.ics`) calendars, stored as a [vdir](https://vdirsyncer.pimutils.org/en/stable/vdir.html) (one `.ics` file per event in a directory, as [vdirsyncer](https://github.com/pimutils/vdirsyncer) keeps them). The server parses and writes the files itself: it needs no khal and no Python, only Node.

Files are read and written as iCalendar ([RFC 5545](https://www.rfc-editor.org/rfc/rfc5545)), with invitations and replies following iTIP ([RFC 5546](https://www.rfc-editor.org/rfc/rfc5546)) and iMIP addresses ([RFC 6047](https://www.rfc-editor.org/rfc/rfc6047)) and the storage rules of CalDAV ([RFC 4791](https://www.rfc-editor.org/rfc/rfc4791)) and vdir. Every requirement is tracked in the [conformance report](docs/conformance.md).

Formerly called `mcp-khal`: version 2.x ran the `khal` command line tool, and versions up to 3.x kept the name after dropping it. See the [changelog](CHANGELOG.md).

## Tools

| Tool | Purpose | Parameters |
|---|---|---|
| `list_calendars` | List the configured calendars | — |
| `list_events` | List events in a range of days (default: today + 7 days) | `range?`, `calendar?` |
| `events_in_range` | List all events intersecting the days from `start` up to `end` | `start`, `end`, `calendar?` |
| `search_events` | Search events by text | `query`, `calendar?`, `range?` |
| `refresh_cache` | Have the [event cache](#event-cache) index calendars again after `.ics` files were created, changed or removed by other means (runs in the background and changes no calendar file) | `calendar?`, `files?` |
| `new_event` | Create an event or a recurring series | `start`, `end?`, `duration?`, `timezone?`, `summary`, `calendar?`, `location?`, `description?`, `alarm?`, `recurrence?`, `attendees?`, `organizer?` |
| `update_event` | Change an existing event, all of a series, one occurrence or the occurrences from a date on | `calendar`, `uid`, `scope?`, `date?`, `summary?`, `location?`, `description?`, `start?`, `end?` |
| `end_event_series` | End a recurring event after a given day | `calendar`, `uid`, `last_date` |
| `respond_to_event` | Accept, decline or mark as tentative an invitation (needs the calendar's `email`) | `calendar`, `uid`, `response`, `scope?`, `date?` |

The three read tools return a JSON array of events with the fields `calendar`, `startDate`, `startTime`, `endDate`, `endTime`, `title`, `location`, `organizer`, `attendees`, `uid`, `status`, `cancelled`, `allDay`, `repeatPattern` and `description`. `attendees` lists the invitees by name and address; accept/decline status is not part of the output. Recurring events are expanded: each occurrence in the range is one entry. Files that could not be read or expanded (unparsable, over 2 MiB, duplicate uid, unknown time zone) are listed after the JSON as problems, never silently dropped.

### Ranges
The range of `list_events` and `search_events` is ISO, not free text. The grammar is exactly this, case-insensitive:

| `range` | Days |
|---|---|
| `''` (omitted) | today and the next 7 days |
| `today`, `tomorrow`, `YYYY-MM-DD` | that one day |
| `A B` | from day `A` up to, not including, day `B` (`2026-11-01 2026-11-08`) |
| `A Nd` | `N` days starting at `A` (`today 7d`), N from 1 to 3660 |

`A` and `B` are `today`, `tomorrow` or a date. `events_in_range` takes `start` and `end` as two such day words (the end day is exclusive). Weekday names, `yesterday`, `now`, `eod`, `week` and locale date formats are not understood. Days are calendar days in the server's [time zone](#time-zones), so a range across a DST change is still whole days. An event is in the range when it intersects the half-open interval `[start of the first day, start of the end day)`; an event that merely ends at the start is not in it. `search_events` matches a case-insensitive substring of title, location or description (no patterns) and, without a `range`, looks a year back and a year ahead.

### Writing
`new_event`, `update_event`, `end_event_series` and `respond_to_event` are the tools that write. Their descriptions tell the calling agent to ask the user for confirmation first (and never to invite attendees without explicit approval). The other tools are read-only and also work on read-only calendars; on a calendar directory that is not writable, the tools that write fail with a message naming the directory. They never use the [event cache](#event-cache): they find and edit events in the calendar files themselves and only tell the cache afterwards that the directory changed. If the title of a new event contains `/`, the event is still created, but the result ends with a warning for the agent: some CalDAV servers have synchronization problems with such titles.

`new_event` takes structured fields and writes a new `.ics` file into the calendar's `path`:
- `start` is `YYYY-MM-DD` for an all-day event (then `end` is the last day, inclusive) or `YYYY-MM-DDTHH:MM` for a timed one.
- Give `end` (same form) or `duration` (`1h`, `30m`, `1h30m`, `2d`), not both. With neither, a timed event lasts one hour and an all-day event one day. A timed event must end after it starts.
- `timezone` is an IANA zone name (`Europe/Berlin`) in which a timed event's `start` and `end` are read; the default is the server's [time zone](#time-zones). It is ignored for all-day events.
- The file name is a plain token derived from the uid (letters, digits, `.`, `_`, `-`; never `@`, which vdirsyncer has trouble with), and an existing file is never overwritten.

`update_event` rewrites the event's `.ics` file atomically, and the previous version is not kept: it cannot be undone. Its description says so and tells the agent to ask the user first. The event is identified by `calendar` and `uid` (both are in the output of the read tools). Only the given fields change; an empty `location` or `description` removes it. `start` (`YYYY-MM-DD HH:MM`) and `end` (`HH:MM`, same day) go together and are in the event's own time zone (UTC for an event stored in UTC). All-day events cannot be moved. Attendees are not touched and no invitation update is sent. SEQUENCE, LAST-MODIFIED and DTSTAMP are updated.

For a recurring event `scope` says what changes, so the agent never touches ICS itself, and each is one call:

| `scope` | Needs | What happens |
|---|---|---|
| `all` (default) | – | The whole series changes, and moves if `start`/`end` are given. Refused for a series with exceptions when moving. Exceptions keep their own text. |
| `instance` | `date` | Only the occurrence on `date` changes; it may be moved to another day. An exception (`RECURRENCE-ID`) is written into the same file, or the existing one for that day is changed. The series stays as it is. |
| `from_date` | `date` | The occurrence on `date` and all after it change. The series is split: the old one ends one second before that occurrence (`UNTIL`, in the form RFC 5545 requires for its time zone), and the rest becomes a new series with a new uid in a new `.ics` file; a `COUNT` is carried over (the new series gets the occurrences that were left). Only the time of day can change, not the date. Refused when the series has exceptions or listed dates on or after `date`; change those with `instance`. |

`date` (`YYYY-MM-DD`) must be a day on which the series has an occurrence, so excluded days and days beyond the end of the series are refused before anything is written. For `from_date` the new series is written first, so a failure in between leaves a duplicate rather than losing events.

`end_event_series` makes `last_date` (`YYYY-MM-DD`, an existing occurrence after the first) the last occurrence: the rule gets an `UNTIL` just after it (replacing a `COUNT`) and exceptions after it are dropped. It rewrites the `.ics` file like `update_event`, cannot be undone, and says so in its description. It never removes a whole event, and no cancellation is sent to attendees.

`respond_to_event` sets the `PARTSTAT` of the user's own `ATTENDEE` line (`ACCEPTED`, `DECLINED` or `TENTATIVE`) and drops the `RSVP` request, leaving `SEQUENCE` and every other attendee alone. The user is the calendar's configured `email` (matched case-insensitively against the attendees); the call is refused when that address is not invited. `scope` is `all` (default: the main event and every exception that lists the user) or `instance` with `date` (one occurrence; an exception is written for it). It rewrites the `.ics` file like `update_event` and cannot be undone. The server sends nothing, so the organizer only learns of the answer if the user's sync or mail tooling does that; the tool result says so.

### Input checks
Everything an agent passes in is checked before anything is read or written, and a failed check changes nothing:
- **Shape (schema):** `calendar` and `uid` at most 255 characters; summary and location at most 1,000, description at most 20,000; days exactly `YYYY-MM-DD` (then checked to be a real date); times exactly `YYYY-MM-DDTHH:MM`; `scope` and `response` only the listed values; `timezone` a known IANA zone.
- **Text** (summary, location, description): no control characters or Unicode line/paragraph separators; line breaks, `,`, `;` and `\` are escaped, so text can never add ICS lines or properties.
- **Files:** a calendar is addressed by its configured `path`, never by a path from the call. Events are found by `uid` among the `.ics` files of that directory only (directories, other files and files over 2 MiB are skipped). A new file gets a plain name (letters, digits, `.`, `_`, `-`; never `@`, which vdirsyncer has trouble with) and never overwrites an existing one. Writes go to a temporary file in the same directory and are renamed over the old one.

### Event cache
The server keeps a derived copy of the calendar files in one SQLite database, the event cache, so that a calendar does not have to be parsed again for every call. The calendar files remain the only source of truth: the cache can be deleted at any time, and the server then builds it again. It lives at `$XDG_CACHE_HOME/mcp-vdir/cache.sqlite`, else `~/.cache/mcp-vdir/cache.sqlite` (see [Environment variables](#environment-variables)). Its files are created with mode `0600` in a directory with mode `0700`.

- **Reading.** `list_events`, `events_in_range` and `search_events` answer from the cache for a calendar only when its directory was indexed as a whole and every event file still has the state it had when it was indexed (device, inode, size, modification time, change time). In every other case (a file was added, changed or removed by another program, the directory was not indexed completely, the database cannot be used) they read the files of that calendar directly, with exactly the output they had without the cache, and have the directory indexed in the background.
- **Events that are not public.** For a file whose event has a `CLASS` other than `PUBLIC`, the cache keeps only that the file exists, its state and the uid: no line and no other property. A calendar with such a file is always read from its files directly.
- **Writing.** The tools that write never use the cache: they read and write the calendar files as described under [Writing](#writing) and only tell the cache afterwards that the directory changed.
- **In the background.** Indexing runs in worker threads (how many: `cacheWorkers`, 1 to 8, default 2) and never makes a tool call wait. A worker that dies, or that does not answer within two minutes, is started again and its work is queued again; after five failed attempts the work waits for the next periodic check. Changes made by other programs (vdirsyncer, an editor, an agent) are noticed by watching the calendar directories (changes of one directory are collected for 250 ms) and by a check of every directory every 60 seconds. Several server processes may share the database: their work is coordinated by SQLite and by numbers that grow with every write. The cache has a version: a database from an older version of mcp-vdir is built again, and one written by a newer version is left alone and not written to by an older version. A damaged database file is set aside (renamed, never deleted) and built again.
- **When it cannot be used.** If the cache directory cannot be used (it cannot be written to, it is a symbolic link, it lies inside a calendar directory or a calendar lies inside it, or it is the directory of the config file or lies above it), the server logs why on stderr and reads the calendar files directly. The server starts all the same.
- **Privacy.** Nothing in the cache, in the log or in the answer of `refresh_cache` reveals details of an event whose `CLASS` is not `PUBLIC`.

`refresh_cache` has the cache index calendars again. It is meant for `.ics` files that were created, changed or removed by other means, for example a file an agent wrote itself (the server notices such changes on its own within about a minute; the tool makes it index them now). It changes no calendar file, so the agent does not need to ask the user for confirmation, and it works on read-only calendars.

| Arguments | What is queued |
|---|---|
| none | Every configured calendar |
| `calendar` | That calendar |
| `calendar` and `files` | Only these files of the calendar; they are read again even when they seem unchanged |

`files` is an array of plain `.ics` file names such as `abc123.ics` (at most 1000). `files` without `calendar`, an unknown calendar, an empty array, and names that contain a directory, do not end in `.ics` (for example a temporary `a.ics.tmp`), start with `.` (hidden) or contain `@` are refused as errors before anything is queued. A file that no longer exists is forgotten. The answer comes at once and says what was queued, never that the work has finished. When the cache belongs to a newer version of mcp-vdir, or cannot be used right now, the tool says so and queues nothing.

### Default calendar
When a `new_event` call names no `calendar`, the event goes to `defaultCalendar` from the config. It is required when several calendars are configured and optional when there is exactly one (that one is then used). The server checks at startup that it is one of the configured calendars. The order in which calendars are configured is irrelevant; calendar names are shown sorted.

### Recurring events
`recurrence` is `{ pattern, ending? }`. For a series, `start` must be `YYYY-MM-DDTHH:MM` (the first occurrence, which must match the pattern) and the duration comes from `end` or `duration`.

`pattern` is one of:
- `{ "kind": "daily", "interval"?: n }`
- `{ "kind": "weekly", "interval"?: n, "weekdays": [...] }`
- `{ "kind": "monthly_day", "interval"?: n, "day": 1-31 }`
- `{ "kind": "monthly_weekday", "interval"?: n, "nth": 1-4 | -1, "weekday": "..." }`
- `{ "kind": "monthly_weekdays", "interval"?: n, "nths": [1-4 | -1, ...], "weekday": "..." }`
- `{ "kind": "yearly", "interval"?: n }`

`ending` is `{ "kind": "never" }`, `{ "kind": "count", "count": n }` or `{ "kind": "until", "date": "YYYY-MM-DD" }`.

Examples: every 2nd Wednesday of the month `{ "pattern": { "kind": "monthly_weekday", "nth": 2, "weekday": "wednesday" } }`; the 2nd and 4th Monday `{ "pattern": { "kind": "monthly_weekdays", "nths": [2, 4], "weekday": "monday" } }` (written as `FREQ=MONTHLY;BYDAY=2MO,4MO`).

#### Outlook and Exchange: several positions in one rule
`BYDAY=2MO,4MO` is valid RFC 5545, but Outlook and Exchange model a monthly rule as one "nth weekday", so (as reported by Outlook users) they show only one of the positions or reject the event. Therefore a `new_event` that writes a `monthly_weekdays` pattern with several positions:
- by default writes the one RFC 5545 rule and adds a `WARNING` to its result; the tool description tells the assistant to ask the user beforehand whether they or the attendees use Outlook or Exchange;
- with `"compat": "single_position_series"` writes one standard `monthly_weekday` series per position instead (one file and one `uid` each, all named in the result; the first keeps the `uid`, the others get `-2`, `-3`, ...). Each series starts on its position's first day on or after `start` (`start` itself must be one of the positions), with the same time of day, duration and zone, and the same reminder and invitees. An `ending` of `count` is refused with it (it would count per series); `until` and `never` work. The series are independent afterwards: `update_event` and `end_event_series` act on one `uid` at a time. The option has no effect on other patterns or on a single position.

Reading expands any RFC 5545 recurrence found in the files, not only these patterns: `RRULE` (including `BYSETPOS`, `BYDAY` and the like), `RDATE`, `EXDATE`, single overrides (`RECURRENCE-ID`) and `RANGE=THISANDFUTURE`. `RDATE;VALUE=PERIOD` and `RANGE=THISANDPRIOR` are not supported and are reported as problems. A series without an end is expanded only as far as the requested range.

### Time zones
The server's own time zone, the host zone, decides what a time without zone means: the range days of the read tools, the times of `new_event` without `timezone`, and how times are shown. It is read once at startup from the runtime (`Intl.DateTimeFormat().resolvedOptions().timeZone`), which follows the `TZ` environment variable and otherwise the system's zone, and it is logged in the startup line. There is no config key for it. In a container, which usually has no zone configured and then reports `UTC`, set `TZ` (for example `TZ=Europe/Berlin`) in the environment of the server. A value that is not a known IANA zone stops the server at startup.

Events keep their own zone. A recurring event is expanded as wall-clock time in its zone (a daily 09:00 stays 09:00 across a DST change; HOURLY, MINUTELY and SECONDLY rules without BYxxx parts step in exact elapsed time, and with BYxxx parts they follow the wall clock too), and its occurrences are shown in the host zone. A yearly or monthly rule that starts on Feb 29 or on day 29 to 31 skips the months and years that lack the date (as RFC 5545 says), without BYxxx parts as well as with them. Floating times (no zone) are read as host-zone time. An unknown `TZID` is reported as a problem for that event and not guessed; the Windows zone names that Outlook writes are mapped to IANA zones. Timed events written by `new_event` carry a `VTIMEZONE` generated from the IANA zone; a `VTIMEZONE` that comes with an event is kept.

### Invites
With `attendees` (email addresses), `new_event` writes an event with `ORGANIZER` and one `ATTENDEE` per address. The organizer is `organizer` if given, else the calendar's `email` from the config (`calendars.<name>.email`), else the calendar name if it is an email address; otherwise the call fails. The server does not send the invites; that is left to your sync/mail tooling.

### Reminders
`new_event` can set one reminder per event, given as `<n>m`, `<n>h` or `<n>d` (minutes, hours or days before the start, n from 0 to 9999), for example `15m`, `2h` or `1d`. `0m` means "at the start". `none` means no reminder. The reminder is written as a display `VALARM`.

If `alarm` is not given, the reminder comes from the configuration (see [Configuration](#configuration)). In order of precedence:
1. the `alarm` of the call (`none` switches a configured reminder off for this event),
2. the calendar's own `alarm` (`calendars.<name>.alarm`),
3. no reminder.

There is no global default reminder: a reminder belongs to a calendar. A call that names no `calendar` goes to the [default calendar](#default-calendar) and gets that calendar's reminder.

Why this exists: a reminder is part of the event itself (a `VALARM`), and vdirsyncer syncs it unchanged. A server's own "default notifications" are not reliably applied to events that arrive without one, so setting a default here makes the reminder independent of the server.

## Usage
```
npm install && npm run build
```
MCP client config:
```json
{ "mcpServers": { "calendar": { "command": "node", "args": ["/path/to/mcp-vdir/dist/cli.js"] } } }
```

### Setup (not a tool)
```
npm run setup        # or: node dist/cli.js setup
```
Asks for your email address on each configured calendar (saved as that calendar's `email`) and, when there are several calendars, for the calendar new events go to (`defaultCalendar`). Existing values are prefilled and editable; submit blank to skip. It never invents calendars: each calendar and its `path` must be in the config file (see below). Rerun any time: everything else in the file is preserved.

### Configuration
The server reads its environment and one JSON config file once, at startup. Nothing is re-read while it runs, so restart it after changing either.

The config file is `$MCP_VDIR_CONFIG`, else `$XDG_CONFIG_HOME/mcp-vdir.json`, else `~/.config/mcp-vdir.json`. A missing file means no calendars. The file needs at least one calendar with a `path`; `defaultCalendar` is required with several:

```json
{
  "defaultCalendar": "work",
  "cacheWorkers": 2,
  "calendars": {
    "work": { "path": "/home/me/.local/share/calendars/work", "email": "me@example.com", "alarm": "1d" },
    "private": { "path": "/home/me/.local/share/calendars/private", "email": "me@example.org", "alarm": "none" },
    "school": { "path": "/home/me/.local/share/calendars/school", "alarm": "90m" }
  }
}
```

A ready-to-copy version is installed with the package at `share/doc/mcp-vdir/examples/mcp-vdir.json` (in the Nix package, in the npm tarball as `examples/mcp-vdir.json`, and in the repository as [`examples/mcp-vdir.json`](examples/mcp-vdir.json)). A test parses it, so it always matches what the server accepts.

| Key | Default | Meaning |
|---|---|---|
| `defaultCalendar` | unset | The calendar `new_event` uses when a call names none. Required when several calendars are configured, optional with one. Checked against `calendars` at startup. See [Default calendar](#default-calendar). |
| `cacheWorkers` | `2` | Number of background threads that index the event cache (1 to 8). Read once at startup; applies per server process. |
| `calendars` | `{ }` | One object per calendar, by name. The name is what the tools show and take as `calendar`. |

Each entry of `calendars` has one required and two optional fields and nothing else (a typo such as `emial` is an error):

| Field | Meaning |
|---|---|
| `path` | Required. Absolute path of the calendar's vdir: the directory of its `.ics` files (with vdirsyncer, the `path` of its `filesystem` storage). Not recursive: only the files directly in it are read. Different for every calendar. Checked at startup: a readable directory; the server refuses to start otherwise and lists every affected directory. A directory that is not writable is fine: the reading tools work and the tools that write fail with a message. |
| `email` | Your address on this calendar: the organizer of invites created there, and who answers invitations. Written by `mcp-vdir setup`. |
| `alarm` | Reminder for new events on this calendar; `none` or unset means no reminder. |

Reminders are `<n>m`, `<n>h` or `<n>d` (n from 0 to 9999; lowercase unit, no spaces inside) or `none`. They are validated when the config is read (see [Validation at startup](#validation-at-startup)), and an invalid value stops the server at startup naming the key and the value. These are rejected: `15` (no unit), `-5m` (negative), `1w`, `1.5d`, `5 m`, `5M`, `None`, `1d2h`, an empty string and anything that is not a string.

#### Environment variables
Every setting of the config file can also be set, or overridden, by an environment variable. The names follow one rule: `MCP_VDIR_`, then the key path in capitals, every part joined by a single `_`.

| Config key | Environment variable |
|---|---|
| `defaultCalendar` | `MCP_VDIR_DEFAULT_CALENDAR` |
| `cacheWorkers` | `MCP_VDIR_CACHE_WORKERS` |
| `calendars.<name>.path` | `MCP_VDIR_CALENDARS_<NAME>_PATH` |
| `calendars.<name>.email` | `MCP_VDIR_CALENDARS_<NAME>_EMAIL` |
| `calendars.<name>.alarm` | `MCP_VDIR_CALENDARS_<NAME>_ALARM` |

`<NAME>` is the calendar name in capitals, with every run of characters other than `A–Z` and `0–9` turned into one `_` (`work-1` becomes `WORK_1`). A calendar is found by that form, so `MCP_VDIR_CALENDARS_WORK_1_ALARM=15m` sets the reminder of the calendar `work-1` of the file. The calendar settings are a fixed set (`path`, `email`, `alarm`), so the setting is always the last part and the calendar everything between: an underscore inside a name is not ambiguous. A variable beats the file; an empty or blank variable counts as unset. A calendar that is only in the environment is named by its `<NAME>` in lower case (`MCP_VDIR_CALENDARS_PRIVATE_PATH` creates the calendar `private`), and it needs its `_PATH`, so the whole configuration can come from the environment and the file can be absent.

A variable that starts with `MCP_VDIR_CALENDARS_` but is not one of these settings (`MCP_VDIR_CALENDARS_WORK_COLOR`, a lower-case name, a doubled underscore) stops the server at startup, as does a name two calendars of the file share (`a-b` and `a b`), because it could not be told apart. A wrong value is reported with the name of the variable, not of the file key. Three further variables do not set config values:

| Environment variable | Meaning |
|---|---|
| `MCP_VDIR_CONFIG` | Path of the config file (absolute). |
| `XDG_CONFIG_HOME` | Base directory of the config file when `MCP_VDIR_CONFIG` is unset (absolute). |
| `XDG_CACHE_HOME` | Base directory of the event cache (absolute; see below). |
| `TZ` | The server's [time zone](#time-zones), an IANA name. Set it in containers. |

The event cache lives at `$XDG_CACHE_HOME/mcp-vdir/cache.sqlite`, else `~/.cache/mcp-vdir/cache.sqlite`. `XDG_CACHE_HOME` must be an absolute path; there is no config key for the location. It must not be a calendar's directory, contain one, or share its directory with the config file. When the location is unusable the server logs why and reads the calendar files directly; the cache never stops the server from starting.

At startup the server logs its effective configuration as one line on stderr (stdout carries the MCP protocol): the config file path, the host time zone, the reminders and the calendar names. Addresses are masked (`m***@work.com`), values of secret-looking keys (`token`, `password`, `secret`, `api key`, …) and credentials inside URLs are redacted, and the process environment is never logged.

#### Validation at startup
The server checks its configuration when it starts and refuses to start (exit code 1, message on stderr) if anything is wrong, instead of failing later on every call. Nothing is guessed. It reports every problem at once; for example:

```
mcp-vdir cannot start: InvalidInput: 3 problems:
- defaultCalendar must be a calendar name (a string), got 42
- calendars.work.email is not a valid email address, got "nope"
- calendars.school.path must be an absolute path without control characters (no '~', no relative path), got "school"
```

All strings from the environment and the config file are trimmed before they are checked, so `" 15m "` is `15m`. Whitespace inside a value is not removed (`5 m` is invalid), and an environment variable that is empty or only whitespace counts as unset.

First, the values themselves:
- **JSON and keys:** the file must be valid JSON with only the keys above, and every calendar object only `path`, `email` and `alarm`; a typo such as `emial` is an error, not silently ignored.
- **`MCP_VDIR_CONFIG` and `XDG_CONFIG_HOME`:** absolute paths.
- **Calendar names** (the keys of `calendars` and `defaultCalendar`): not empty, no control characters, and unique after trimming.
- **Addresses** must look like email addresses, **reminders** like the section above, and a calendar **`path`** must be present, absolute (no `~`, no relative path, no control characters) and different for every calendar.
- **The host time zone** must be a known IANA zone.

Then the values against the machine:
- `defaultCalendar` is one of the configured calendars, and is set when there are several (with exactly one it is filled in),
- every calendar `path` is a directory that can be read (one that cannot be written only makes the writing tools fail),
- a config file named explicitly by `MCP_VDIR_CONFIG` exists (the default location may be missing: that means no calendars),
- the location of the [event cache](#event-cache) can be used. This is the one check that does not stop the server: when the location cannot be used, the server starts without the cache, says why on stderr and reads the calendar files directly.

`mcp-vdir setup` applies the first group but not the machine checks, so it can still be used to repair a configuration whose directories are gone.

## Standards conformance

The server reads and writes iCalendar (RFC 5545) files in vdir layout and follows RFC 5545, 5546, 6868, 4791 and 7986 where they apply. Every requirement is listed in `spec/*.json` and attributed to a test; the generated report is [`docs/conformance.md`](docs/conformance.md).

What we write is standard only: no vendor `X-` properties, no `METHOD` in stored files, CRLF line endings folded at 75 octets, a generated `VTIMEZONE` for every zone used. Unknown properties and components in existing files are kept as they are when an event is edited.

What we tolerate when reading, because real clients produce it (reported where it matters, never copied into what we write): a byte order mark, bare LF or lone CR line breaks, tab folds, `METHOD` in stored files, a missing `PRODID`, Windows zone names such as `W. Europe Standard Time` (mapped to IANA), and a `VTIMEZONE` that disagrees with IANA (the file's own definition wins). Files we cannot handle safely are skipped and listed as problems: invalid UTF-8, several UIDs or component types in one file, unbalanced `BEGIN`/`END`. An event whose `TZID` can be resolved neither from its `VTIMEZONE`, nor as an IANA or Windows zone name is reported as a problem, never treated as floating time.

Events with `CLASS:PRIVATE` or `CLASS:CONFIDENTIAL` are shown by the read tools without details (time and a placeholder title only) and cannot be found by searching their text. The messages of the writing tools and the problem lines about such an event do not name its organizer, zone or rule either.

## Nix / Home Manager
The flake provides the package, an overlay and a Home Manager module. See [docs/nix.md](docs/nix.md) for the outputs, the module options, wiring it into an MCP client and the vdirsyncer setup.
