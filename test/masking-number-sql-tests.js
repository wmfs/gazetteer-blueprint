/* eslint-env mocha */
'use strict'

const fs = require('fs')
const path = require('path')
const { Client } = require('pg')
const expect = require('chai').expect
// The same cases the JavaScript encoder is tested with, so the two can't drift apart
// A copy of @wmfs/uprn-encode-decode's lib/test-cases.json, so the SQL and JavaScript encoders are checked
// against the same cases. Switch back to requiring it from the package once that version is published.
const cases = require('./fixtures/uprn-mask-test-cases.json')

const FUNCTIONS_SQL = fs.readFileSync(path.resolve(__dirname, '../pg-scripts/create-function.sql'), 'utf8')

// Everything runs in one transaction that is rolled back, so nothing is left in the database.
describe('masking number and search terms SQL functions', function () {
  this.timeout(process.env.TIMEOUT || 10000)

  let client

  before(async function () {
    const connectionString = process.env.PG_CONNECTION_STRING
    if (!connectionString || !/^postgres:\/\/[^:]+:[^@]+@(?:localhost|127\.0\.0\.1).*$/.test(connectionString)) {
      console.log('Skipping SQL function tests: PG_CONNECTION_STRING is not set to a local database')
      this.skip()
    }

    client = new Client({ connectionString })
    await client.connect()
    await client.query('BEGIN')
    await client.query('CREATE SCHEMA IF NOT EXISTS wmfs')
    // wmfs.search_terms is plain SQL, so Postgres checks the tables it reads exist when it's created.
    await client.query('CREATE TABLE IF NOT EXISTS wmfs.gazetteer (uprn bigint, counter int, lpi_status int, postcode text)')
    // Start from the gazetteer's own wmfs.related_uprns, even if a database already has a replacement (rolled back after)
    await client.query('DROP FUNCTION IF EXISTS wmfs.related_uprns(bigint)')
    await client.query(FUNCTIONS_SQL)
  })

  after(async () => {
    if (!client) return
    await client.query('ROLLBACK')
    await client.end()
  })

  const one = async (sql, params) => (await client.query(sql, params)).rows[0].v

  describe('wmfs.uprn_to_mask', () => {
    for (const { uprn, mask } of cases.valid) {
      it(`${uprn} -> ${mask}`, async () => {
        expect(await one('select wmfs.uprn_to_mask($1::bigint) as v', [uprn])).to.eql(mask)
      })
    }

    // only inputs that are numbers, or NULL, can reach the bigint function
    for (const { input, expected, why } of cases.encode.filter(c => c.input === null || /^\s*-?\d{1,13}\s*$/.test(String(c.input)))) {
      it(`${why}: ${JSON.stringify(input)} -> ${JSON.stringify(expected)}`, async () => {
        const uprn = input === null ? null : String(input).trim()
        expect(await one('select wmfs.uprn_to_mask($1::bigint) as v', [uprn])).to.eql(expected)
      })
    }
  })

  describe('wmfs.mask_to_uprn', () => {
    for (const { uprn, mask } of cases.valid) {
      it(`${mask} -> ${uprn}`, async () => {
        expect(await one('select wmfs.mask_to_uprn($1)::text as v', [mask])).to.eql(uprn)
      })
    }

    for (const { input, expected, why } of cases.decode) {
      it(`${why}: ${JSON.stringify(input)} -> ${JSON.stringify(expected)}`, async () => {
        expect(await one('select wmfs.mask_to_uprn($1)::text as v', [input])).to.eql(expected)
      })
    }

    it('every mask decodes back to its UPRN (10,000 random UPRNs)', async () => {
      const bad = await one(`
        select count(*)::int as v
          from (select (1 + floor(random() * 999999999999))::bigint as uprn from generate_series(1, 10000)) r
         where wmfs.mask_to_uprn(wmfs.uprn_to_mask(r.uprn)) is distinct from r.uprn`)
      expect(bad).to.eql(0)
    })
  })

  describe('wmfs.search_terms', () => {
    before(async function () {
      // Only test against rows this test adds, so a local database with real data is never touched
      if (await one('select count(*)::int as v from wmfs.gazetteer') > 0) {
        console.log('Skipping wmfs.search_terms tests: wmfs.gazetteer already has rows in this database')
        this.skip()
      }

      await client.query(`
        INSERT INTO wmfs.gazetteer VALUES
          (90012345678, 1, 8, 'ZZ6 6XX'),
          (90012345678, 2, 1, ' zz6  6nu '),
          (90023456789, 1, 1, 'ZZ66 2QT'),
          (99006, 1, 6, NULL);
      `)
    })

    const terms = uprn => one('select wmfs.search_terms($1) as v', [uprn])
    const mask = uprn => one('select wmfs.uprn_to_mask($1) as v', [uprn])

    it('the UPRN, its masking number, and its postcode with and without its space', async () => {
      expect(await terms(90012345678)).to.have.members(['90012345678', '7ZNR7DM9', 'ZZ6 6NU', 'ZZ66NU'])
    })

    it('takes the postcode from the best gazetteer row, tidied', async () => {
      // the approved row (' zz6  6nu ') wins over the historical one ('ZZ6 6XX')
      expect(await terms(90012345678)).to.not.include('ZZ66XX')
    })

    it('a UPRN not in the gazetteer still gets its UPRN and masking number', async () => {
      expect(await terms(99999)).to.have.members(['99999', await mask(99999)])
    })

    it('never returns NULL', async () => {
      expect(await terms(null)).to.eql([])
      expect(await terms(0)).to.eql([])
      expect(await terms(-1)).to.eql([])
    })

    it('can be joined to other terms with ||', async () => {
      const joined = await one("select (NULL::text[] || wmfs.search_terms(NULL)) || ARRAY['x'] as v")
      expect(joined).to.eql(['x'])
    })

    describe('on its own, with no related UPRNs', () => {
      it('wmfs.related_uprns returns none', async () => {
        expect(await one('select count(*)::int as v from wmfs.related_uprns(90023456789)')).to.eql(0)
      })

      it('only the UPRN itself', async () => {
        expect(await terms(90023456789)).to.have.members(['90023456789', await mask(90023456789), 'ZZ66 2QT', 'ZZ662QT'])
      })
    })

    describe('when wmfs.related_uprns is replaced', () => {
      before(async () => {
        // A made-up replacement: 99006 and 99008 are the same property as 90023456789
        await client.query(`
          CREATE OR REPLACE FUNCTION wmfs.related_uprns(p_uprn bigint)
            RETURNS SETOF bigint LANGUAGE sql STABLE AS $f$
            SELECT r FROM unnest(ARRAY[90023456789, 99006, 99008]::bigint[]) AS r
             WHERE p_uprn IN (90023456789, 99006, 99008) AND r <> p_uprn
          $f$;
        `)
      })

      it('running the script again keeps the replacement', async () => {
        await client.query(FUNCTIONS_SQL)
        expect(await one('select count(*)::int as v from wmfs.related_uprns(90023456789)')).to.eql(2)
      })

      it('includes the related UPRNs, and their masking numbers', async () => {
        const official = await terms(90023456789)
        expect(official).to.include.members(['90023456789', '99006', '99008', 'ZZ66 2QT', 'ZZ662QT'])
        expect(official).to.include(await mask(99006))
      })

      it('a UPRN with no postcode gets the postcode of a related UPRN', async () => {
        expect(await terms(99006)).to.include.members(['99006', '90023456789', '99008', 'ZZ66 2QT', 'ZZ662QT'])
      })
    })
  })
})
