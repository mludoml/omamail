const assert = require('assert')
const { load } = require('./load')
const c = load('agent/AgentCalendar.js')
const calendar = load('calendar/Calendar.js')

const hour = 3600000
const work = { id: 'google:work', kind: 'google', name: 'Work', preferred: true }
const shared = { id: 'google:shared', kind: 'google', name: 'Team\nrota', readOnly: true }
const dentistStart = new Date(2026, 11, 4, 15, 0).getTime()
const dentist = { sourceId: 'google:work', googleId: 'abc', summary: 'Dentist\u0007\r\nBcc: x',
  description: 'Bring card\r\n\u0000second line', location: ' Main St ',
  start: { ms: dentistStart, allDay: false }, end: { ms: dentistStart + hour, allDay: false } }
const tripStart = new Date(2026, 11, 10).getTime()
const trip = { sourceId: 'google:work', googleId: 'trip', summary: 'Trip',
  start: { ms: tripStart, allDay: true }, end: { ms: new Date(2026, 11, 12).getTime(), allDay: true } }
const rota = { sourceId: 'google:shared', googleId: 'rota', summary: 'On call',
  start: { ms: dentistStart, allDay: false }, end: { ms: dentistStart + hour, allDay: false } }
const elsewhere = { sourceId: 'caldav:hidden', uid: 'x', summary: 'Hidden',
  start: { ms: dentistStart, allDay: false } }
const range = c.windowFor(dentistStart)

const found = c.snapshot([work, shared], [trip, rota, dentist, elsewhere], ['Holidays'], range)
const snap = found.calendar
assert.deepEqual(snap.calendars, [
  { ref: 'c1', name: 'Work', writable: true, default: true },
  { ref: 'c2', name: 'Team rota', writable: false }])
// Events come in time order, only from the calendars asked, and say nothing
// a backend line check would refuse.
assert.deepEqual(snap.events.map(e => e.title), ['Dentist Bcc: x', 'On call', 'Trip'])
assert.ok(!/[\u0000-\u001f]/.test(snap.events.map(e => e.title + (e.location || '')).join('')))
assert.equal(snap.events[0].notes, 'Bring card\nsecond line')
assert.equal(snap.events[0].location, 'Main St')
assert.equal(snap.events[1].writable, false, 'an event on a read-only calendar cannot be proposed against')
// A whole day says the last day it covers, not the midnight after it.
assert.equal(snap.events[2].start, '2026-12-10')
assert.equal(snap.events[2].end, '2026-12-11')
assert.equal(snap.events[2].allDay, true)
assert.deepEqual(snap.incomplete, ['Holidays'])
// The identities live only in the refs, keyed the way the calendar keys events.
assert.ok(!JSON.stringify(snap).includes('google:work'))
assert.deepEqual(found.calendarRefs.e1, { sourceId: 'google:work', key: calendar.eventKey(dentist), startMs: dentistStart })
assert.deepEqual(found.calendarRefs.c2, { sourceId: 'google:shared' })
assert.equal(Object.keys(found.calendarRefs).length, 5)
assert.ok(/^2026-12-04T15:00:00[+-]\d\d:\d\d$/.test(snap.events[0].start))

const many = []
for (let i = 0; i < c.EVENTS_MAX + 5; i++)
  many.push({ sourceId: 'google:work', googleId: 'e' + i, summary: 'E' + i,
    start: { ms: dentistStart + i * hour, allDay: false } })
assert.equal(c.snapshot([work], many, [], range).calendar.events.length, c.EVENTS_MAX)

// A change that moves only the start keeps the event's own length, and the
// editor opens on the event as it is now with the proposed fields over it.
const moved = c.prefill({ action: 'update', changes: { startMs: dentistStart + 2 * hour, allDay: false } }, dentist, 'acct')
assert.equal(moved.editingEvent, dentist)
assert.equal(moved.startMs, dentistStart + 2 * hour)
assert.equal(moved.endMs, dentistStart + 3 * hour)
assert.equal(moved.title, undefined, 'an unchanged title is not overwritten')
const renamed = c.prefill({ action: 'update', changes: { title: 'Dentist (moved)' } }, dentist, 'acct')
assert.equal(renamed.startMs, dentistStart)
assert.equal(renamed.endMs, dentistStart + hour)
assert.equal(renamed.title, 'Dentist (moved)')
const created = c.prefill({ action: 'create', sourceId: 'google:work',
  changes: { title: 'Call', startMs: dentistStart, endMs: dentistStart + hour, allDay: false, notes: 'n' } }, null, 'acct')
assert.deepEqual(created, { accountId: 'acct', title: 'Call', startMs: dentistStart, endMs: dentistStart + hour,
  allDay: false, location: '', description: 'n', sourceId: 'google:work' })

assert.equal(c.proposalTitle({ eventTitle: 'Dentist', changes: { title: 'Orthodontist' } }), 'Dentist → Orthodontist')
assert.equal(c.proposalTitle({ action: 'delete', eventTitle: 'Dentist', changes: {} }), 'Dentist')
console.log('agent calendar: ok')
