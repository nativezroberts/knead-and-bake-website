const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../src/js/market-dates.js'), 'utf8')
  .replace('export async function getMarketInfo()', 'async function getMarketInfo()');

const zones = ['America/Chicago', 'UTC', 'America/New_York', 'America/Los_Angeles'];
const cases = [
  ['2026-12-27T22:05:44Z', [], '2027-01-02', 'Saturday, January 2, 2027', true],
  ['2026-12-23T16:00:00Z', [{ date: '2026-12-26', reason: 'Christmas' }], '2027-01-02', 'Saturday, January 2, 2027', true],
  ['2027-03-13T14:59:00Z', [], '2027-03-13', 'Saturday, March 13, 2027', true],
  ['2027-03-13T15:00:00Z', [], '2027-03-13', 'Saturday, March 13, 2027', false],
  ['2027-03-20T13:59:00Z', [], '2027-03-20', 'Saturday, March 20, 2027', true],
  ['2027-03-20T14:00:00Z', [], '2027-03-20', 'Saturday, March 20, 2027', false],
];

async function marketInfoAt(timestamp, skipDates) {
  const fixedTime = Date.parse(timestamp);
  class FixedDate extends Date {
    constructor(...args) { super(...(args.length ? args : [fixedTime])); }
    static now() { return fixedTime; }
  }
  const context = vm.createContext({
    Date: FixedDate,
    window: {},
    console,
    fetch: async () => ({ ok: true, json: async () => ({ skipDates }) }),
  });
  vm.runInContext(source, context);
  return context.getMarketInfo();
}

test('market calendar labels and Central cutoff are independent of viewer timezone', async t => {
  const originalTZ = process.env.TZ;
  t.after(() => {
    if (originalTZ === undefined) delete process.env.TZ;
    else process.env.TZ = originalTZ;
  });
  for (const tz of zones) {
    process.env.TZ = tz;
    for (const [timestamp, skipDates, iso, label, open] of cases) {
      await t.test(`${tz} @ ${timestamp}`, async () => {
        const info = await marketInfoAt(timestamp, skipDates);
        assert.equal(info.nextMarket.dateISO, iso);
        assert.equal(info.nextMarket.date, label);
        assert.equal(info.nextMarket.preorderCutoff, label + ' at 9:00 AM Central');
        assert.equal(info.preorderOpen, open);
        assert.equal(info.skippedThisWeek, skipDates.length > 0);
        if (skipDates.length) {
          assert.equal(info.skippedDateISO, '2026-12-26');
          assert.equal(info.skippedDate, 'Saturday, December 26, 2026');
          assert.equal(info.skipReason, 'Christmas');
        }
      });
    }
  }
});
