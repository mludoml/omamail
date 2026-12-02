.pragma library

.import "../calendar/Calendar.js" as Calendar
.import "../calendar/Sources.js" as Sources
.import "Agent.js" as Agent

// The owner's calendar as an ask carries it, and the changes the agent
// proposes to it. The model reads short references — `c1` for a calendar,
// `e1` for an event — and never a provider identity: those stay in the refs
// Rust keeps beside the snapshot and copies into a proposal. A proposal opens
// the event editor or the delete confirmation; nothing here writes.

// What one ask shows: a week back for "the meeting we had", two months on for
// everything being planned, and no more events than a prompt should carry.
var PAST_DAYS = 7
var FUTURE_DAYS = 60
var EVENTS_MAX = 400
var CALENDARS_MAX = 50
var TITLE_MAX = 300
var NAME_MAX = 200
var LOCATION_MAX = 300
var NOTES_MAX = 1000

function windowFor(nowMs) {
  var start = new Date(Number(nowMs) || Date.now())
  start.setHours(0, 0, 0, 0)
  start.setDate(start.getDate() - PAST_DAYS)
  var end = new Date(start.getTime())
  end.setDate(end.getDate() + PAST_DAYS + FUTURE_DAYS)
  return { startMs: start.getTime(), endMs: end.getTime() }
}

// One line of text the backend accepts as one: no control characters at all,
// whitespace folded, and cut to size.
function line(value, limit) {
  return String(value || "").replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(/\s+/g, " ").trim().slice(0, limit).trim()
}

// Notes keep their line breaks and tabs; every other control character goes.
function lines(value, limit) {
  return String(value || "").replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "").trim().slice(0, limit).trim()
}

function two(n) { return n < 10 ? "0" + n : String(n) }

function isoDay(date) {
  return date.getFullYear() + "-" + two(date.getMonth() + 1) + "-" + two(date.getDate())
}

// A moment as the owner's clock reads it, with the offset that says so.
function isoLocal(ms) {
  var date = new Date(Number(ms))
  var offset = -date.getTimezoneOffset()
  var sign = offset < 0 ? "-" : "+"
  var abs = Math.abs(offset)
  return isoDay(date) + "T" + two(date.getHours()) + ":" + two(date.getMinutes()) + ":"
    + two(date.getSeconds()) + sign + two(Math.floor(abs / 60)) + ":" + two(abs % 60)
}

function recurring(event) {
  return !!(event.recurringEventId || event.recurrenceRule || event.recurrence
    || Number(event.recurrenceIdMs) > 0)
}

// The snapshot and its refs out of the events a read found. `sources` are the
// calendars that were asked, `failed` the names of those that did not answer.
function snapshot(sources, events, failed, range) {
  var calendars = []
  var refs = {}
  var bySource = {}
  var list = Array.isArray(sources) ? sources.slice(0, CALENDARS_MAX) : []
  for (var i = 0; i < list.length; i++) {
    var source = list[i] || {}
    var id = String(source.id || "")
    if (id === "" || bySource[id]) continue
    var ref = "c" + (calendars.length + 1)
    bySource[id] = { ref: ref, source: source }
    var entry = { ref: ref, name: line(source.name || "Calendar", NAME_MAX) || "Calendar",
      writable: Sources.writable(source) && Calendar.writeRefusal(source, null) === "" }
    if (source.preferred === true) entry["default"] = true
    calendars.push(entry)
    refs[ref] = { sourceId: id }
  }
  var rows = (Array.isArray(events) ? events.slice() : []).filter(function(event) {
    return !!event && !!event.start && Number(event.start.ms) > 0
      && !!bySource[String(event.sourceId || "")]
  })
  rows.sort(Calendar.compareEvents)
  var out = []
  for (var e = 0; e < rows.length && out.length < EVENTS_MAX; e++) {
    var event = rows[e]
    var owner = bySource[String(event.sourceId)]
    var key = Calendar.eventKey(event)
    if (key === "") continue
    var allDay = !!event.start.allDay
    var startMs = Number(event.start.ms)
    var endMs = event.end ? Number(event.end.ms) : 0
    var eventRef = "e" + (out.length + 1)
    var row = { ref: eventRef, calendar: owner.ref,
      title: line(event.summary, TITLE_MAX) || "Untitled event",
      start: allDay ? isoDay(new Date(startMs)) : isoLocal(startMs),
      writable: Calendar.writeRefusal(owner.source, event) === "" }
    // A whole day's stored end is the midnight after it; the model reads the
    // last day the event covers.
    if (endMs > startMs) row.end = allDay ? isoDay(new Date(endMs - 1)) : isoLocal(endMs)
    if (allDay) row.allDay = true
    if (line(event.location, LOCATION_MAX) !== "") row.location = line(event.location, LOCATION_MAX)
    if (lines(event.description, NOTES_MAX) !== "") row.notes = lines(event.description, NOTES_MAX)
    if (recurring(event)) row.recurring = true
    out.push(row)
    refs[eventRef] = { sourceId: String(event.sourceId), key: key, startMs: startMs }
  }
  // The day, not the moment: a follow-up resends the calendar only when it
  // changed, and a clock that moved every turn would always change it.
  var calendar = { today: isoDay(new Date()),
    from: isoDay(new Date(range.startMs)), to: isoDay(new Date(range.endMs - 1)),
    calendars: calendars, events: out }
  var missing = (Array.isArray(failed) ? failed : []).map(function(name) { return line(name, NAME_MAX) })
    .filter(function(name) { return name !== "" }).slice(0, CALENDARS_MAX)
  if (missing.length) calendar.incomplete = missing
  return { calendar: calendar, calendarRefs: refs }
}

function isCalendarProposal(proposal) {
  return !!proposal && String(proposal.type || "") === "calendar"
}

function actionLabel(proposal) {
  var action = String(proposal && proposal.action || "")
  if (action === "create") return "Add to calendar"
  if (action === "update") return "Change event"
  if (action === "delete") return "Delete event"
  return "Calendar"
}

function proposalTitle(proposal) {
  var changes = proposal && proposal.changes || {}
  var original = String(proposal && proposal.eventTitle || "")
  if (changes.title !== undefined && original !== "" && String(changes.title) !== original)
    return original + " → " + String(changes.title)
  return String(changes.title !== undefined ? changes.title : original)
}

// When the proposal puts the event, said the way a suggestion says it; an
// update that moves only one end reads against the event's original start.
function proposalWhen(proposal, nowMs) {
  var changes = proposal && proposal.changes || {}
  if (String(proposal && proposal.action || "") === "delete")
    return Agent.suggestionWhen({ startMs: proposal.eventStartMs, endMs: 0 }, nowMs)
  if (changes.startMs === undefined && changes.endMs === undefined) return ""
  if (changes.startMs === undefined)
    return "Ends " + Agent.suggestionWhen({ startMs: changes.endMs, endMs: 0 }, nowMs)
  return Agent.suggestionWhen({ startMs: changes.startMs, endMs: changes.endMs || 0,
    allDay: changes.allDay === true }, nowMs)
}

function proposalDetails(proposal) {
  var changes = proposal && proposal.changes || {}
  var out = []
  if (changes.location !== undefined)
    out.push(String(changes.location) === "" ? "No location" : "Location: " + String(changes.location))
  if (changes.notes !== undefined)
    out.push(String(changes.notes) === "" ? "No notes" : "Notes: " + String(changes.notes))
  return out.join("\n")
}

// What the event editor opens with. A new event goes to the proposed calendar
// when it names one; a change opens the event as it is now, with the proposed
// fields over it, and keeps its length when only the start moves.
function prefill(proposal, event, accountId) {
  var changes = proposal && proposal.changes || {}
  var base = { accountId: String(accountId || "") }
  if (String(proposal.action) === "create") {
    base.title = String(changes.title || "")
    base.startMs = Number(changes.startMs) || 0
    base.endMs = Number(changes.endMs) || 0
    base.allDay = changes.allDay === true
    base.location = String(changes.location || "")
    base.description = String(changes.notes || "")
    if (String(proposal.sourceId || "") !== "") base.sourceId = String(proposal.sourceId)
    return base
  }
  var startMs = Number(event.start.ms)
  var endMs = event.end ? Number(event.end.ms) : startMs + 3600000
  var allDay = changes.allDay !== undefined ? changes.allDay === true : !!event.start.allDay
  var nextStart = changes.startMs !== undefined ? Number(changes.startMs) : startMs
  var nextEnd = changes.endMs !== undefined ? Number(changes.endMs)
    : nextStart + Math.max(allDay ? 86400000 : 0, endMs - startMs)
  if (nextEnd <= nextStart) nextEnd = nextStart + (allDay ? 86400000 : 3600000)
  base.editingEvent = event
  base.startMs = nextStart
  base.endMs = nextEnd
  base.allDay = allDay
  if (changes.title !== undefined) base.title = String(changes.title)
  if (changes.location !== undefined) base.location = String(changes.location)
  if (changes.notes !== undefined) base.description = String(changes.notes)
  return base
}
