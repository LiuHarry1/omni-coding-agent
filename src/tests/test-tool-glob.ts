/**
 * Quick unit checks for toolGlob matching used by primary agent MCP isolation.
 */
import {
  matchToolGlob,
  isToolNameDisallowed,
  filterToolsRecordByDisallowedGlobs,
  filterDeferredDefsByDisallowedGlobs,
} from '../tools/AgentTool/toolGlob.js'

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(msg)
}

assert(matchToolGlob('wiki-search_foo', 'wiki-search_*'), 'prefix glob')
assert(!matchToolGlob('project-docs_bar', 'wiki-search_*'), 'non-match')
assert(matchToolGlob('Read', 'Read'), 'exact')
assert(
  isToolNameDisallowed('QA_test_guides_search', [
    'project-docs_*',
    'QA_test_guides_*',
  ]),
  'multi pattern',
)

const filtered = filterToolsRecordByDisallowedGlobs(
  {
    Read: 1,
    'wiki-search_a': 2,
    'project-docs_b': 3,
  },
  ['wiki-search_*'],
)
assert(filtered.Read === 1, 'keep Read')
assert(filtered['wiki-search_a'] === undefined, 'drop wiki')
assert(filtered['project-docs_b'] === 3, 'keep docs')

const defs = filterDeferredDefsByDisallowedGlobs(
  [
    { name: 'wiki-search_a', description: 'x' },
    { name: 'project-docs_b', description: 'y' },
  ],
  ['wiki-search_*'],
)
assert(
  defs.length === 1 && defs[0]!.name === 'project-docs_b',
  'deferred filter',
)

console.log('toolGlob checks passed')
