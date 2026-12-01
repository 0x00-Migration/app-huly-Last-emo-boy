import { test, expect } from 'acdev/test'
import { exerciseHuly } from './scenario.mjs'

test('a new Huly workspace supports the five contest workflows',
  fixtures => exerciseHuly({ ...fixtures, expect }), { timeout: 360_000 })
