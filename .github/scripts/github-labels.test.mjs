import assert from 'node:assert/strict'
import { onTestFinished, test } from 'vite-plus/test'
import { inferLabels, labelGithubItem } from './github-labels.mjs'

const sorted = labels => [...new Set(labels)].sort()

for (const [title, expected] of [
  ['fix: preserve selections', 'type: bug'],
  ['fix!: preserve selections', 'type: bug'],
  ['feat: add a new command', 'type: feature'],
  ['docs: explain installation', 'type: docs'],
  ['perf: reduce startup time', 'type: performance'],
  ['refactor: simplify ownership', 'type: maintenance'],
  ['chore: refresh fixtures', 'type: maintenance'],
  ['test: cover recovery', 'type: maintenance'],
  ['ci: tighten permissions', 'type: maintenance'],
  ['build: update packaging', 'type: maintenance'],
  ['style: format modules', 'type: maintenance'],
  ['revert: restore previous behavior', 'type: maintenance']
]) {
  test(`classifies the Conventional Commit title ${title}`, () => {
    assert.ok(inferLabels({ title, isPullRequest: true }).includes(expected))
  })
}

test('dependency scopes and Dependabot take precedence over maintenance or feature wording', () => {
  for (const input of [
    { title: 'build(deps): bump a dependency' },
    { title: 'chore(deps-dev): update a dependency' },
    { title: 'feat: update a dependency', author: 'dependabot[bot]' }
  ]) {
    const types = inferLabels({ ...input, isPullRequest: true }).filter(label =>
      label.startsWith('type: ')
    )
    assert.deepEqual(types, ['type: dependencies'])
  }
})

for (const [title, expected] of [
  ['Add a compact view', 'type: feature'],
  ['Improve item selection', 'type: feature'],
  ['Rebuild the preview', 'type: feature'],
  ['Consider renaming the command', 'type: feature'],
  ['Add a bug report form', 'type: feature'],
  ['Documentation for crash recovery', 'type: docs'],
  ['Crash when opening a project', 'type: bug'],
  ['A regression when opening files', 'type: bug'],
  ['Selection is not working', 'type: bug'],
  ['How do I open a project?', 'type: question']
]) {
  test(`classifies the natural title ${title}`, () => {
    assert.ok(inferLabels({ title }).includes(expected))
  })
}

test('leaves unknown types and human triage decisions unclassified', () => {
  const labels = inferLabels({
    title: 'Some thoughts',
    body: 'Blocked. Good first issue. Help wanted. Draft.'
  })
  assert.ok(!labels.some(label => /^(?:type|status|contrib): /.test(label)))
})

for (const [area, expected] of [
  ['IDE and workspace', 'area: ide'],
  ['Visual editors', 'area: editors'],
  ['Desktop app', 'area: desktop'],
  ['Command-line tools', 'area: cli'],
  ['Build pipeline', 'area: build'],
  ['Language support', 'area: languages'],
  ['Minecraft formats and catalogs', 'area: bedrock'],
  ['Worlds and structures', 'area: worlds'],
  ['VS Code extension', 'area: vscode'],
  ['Website and documentation', 'area: site'],
  ['CI and releases', 'area: ci']
]) {
  test(`maps the issue form area ${area}`, () => {
    assert.ok(
      inferLabels({
        title: 'Some thoughts',
        body: `### Area\n\n${area}\n\n### Details\n\nA description.`
      }).includes(expected)
    )
  })
}

test('the issue form Not sure choice does not invent an area', () => {
  assert.deepEqual(inferLabels({ title: 'Some thoughts', body: '### Area\n\nNot sure' }), [])
})

for (const [choice, expected] of [
  ['Bug fix', 'type: bug'],
  ['New feature or improvement', 'type: feature'],
  ['Documentation', 'type: docs'],
  ['Maintenance or refactor', 'type: maintenance'],
  ['Performance', 'type: performance'],
  ['Dependencies', 'type: dependencies']
]) {
  test(`uses the selected pull request type ${choice}`, () => {
    for (const heading of ['## Type', '### Type']) {
      assert.deepEqual(
        inferLabels({
          title: 'Update behavior',
          isPullRequest: true,
          body: `${heading}\n\n- [x] ${choice}`
        }),
        [expected]
      )
    }
  })
}

test('unchecked pull request template choices and validation prose add no labels', () => {
  assert.deepEqual(
    inferLabels({
      title: 'Update behavior',
      isPullRequest: true,
      body: '## Type\n\n- [ ] Bug fix\n- [ ] New feature or improvement\n- [ ] Documentation\n- [ ] Maintenance or refactor\n- [ ] Performance\n- [ ] Dependencies\n\n## Validation\n\nChecked Rust, WASM, IDE, CLI and VS Code.'
    }),
    []
  )
})

test('Conventional Commit type takes precedence over the checked template choice', () => {
  const labels = inferLabels({
    title: 'fix: preserve selections',
    isPullRequest: true,
    body: '## Type\n\n- [x] New feature or improvement'
  })
  assert.deepEqual(
    labels.filter(label => label.startsWith('type: ')),
    ['type: bug']
  )
})

test('checked prose outside the Type section does not choose a pull request type', () => {
  assert.deepEqual(
    inferLabels({
      title: 'Update behavior',
      isPullRequest: true,
      body: '## Validation\n\n- [x] Dependencies'
    }),
    []
  )
})

test('multiple checked pull request types remain ambiguous', () => {
  assert.deepEqual(
    inferLabels({
      title: 'Update behavior',
      isPullRequest: true,
      body: '## Type\n\n- [x] Bug fix\n- [x] New feature or improvement'
    }),
    []
  )
})

test('fenced or commented examples do not select a pull request type', () => {
  for (const body of [
    '```markdown\n## Type\n\n- [x] Bug fix\n```',
    '~~~markdown\n## Type\n\n- [x] Bug fix\n~~~',
    '<!--\n## Type\n\n- [x] Bug fix\n-->',
    '## Type\n\n```markdown\n- [x] Bug fix\n```'
  ]) {
    assert.deepEqual(inferLabels({ title: 'Update behavior', isPullRequest: true, body }), [])
  }
})

test('issue prose examples do not infer unrelated areas', () => {
  assert.deepEqual(
    inferLabels({
      title: 'Some thoughts',
      body: '<!-- VS Code -->\n\n```text\nCLI\n```\n\n~~~text\nIDE\n~~~'
    }),
    []
  )
})

test('contribution text is treated as data', () => {
  const marker = '__salpLabelTextExecuted'
  assert.equal(globalThis[marker], undefined)
  onTestFinished(() => {
    delete globalThis[marker]
  })
  const body = `globalThis.${marker} = true\n\n$(printf unsafe)\n\n\`\`\`javascript\nthrow new Error('contribution code ran')\n\`\`\``
  assert.deepEqual(
    inferLabels({
      title: 'fix: handle literal backticks and $() safely',
      body,
      isPullRequest: true
    }),
    ['type: bug']
  )
  assert.equal(globalThis[marker], undefined)
})

test('recognizes the Dash crate and the CLI packager', () => {
  for (const [file, area] of [
    ['crates/dash/src/lib.rs', 'build'],
    ['.github/scripts/package-cli.mjs', 'cli']
  ]) {
    const labels = inferLabels({ title: 'Changes', isPullRequest: true, files: [file] })
    assert.ok(labels.includes(`area: ${area}`), file)
  }
})

test('uses pull request filenames, including both sides of a rename', () => {
  assert.deepEqual(
    inferLabels({
      title: 'fix: relocate a source file',
      isPullRequest: true,
      files: [{ filename: 'apps/vscode/src/main.ts', previous_filename: 'crates/cli/src/main.rs' }]
    }),
    sorted(['type: bug', 'area: cli', 'area: vscode', 'lang: javascript', 'lang: rust'])
  )
})

test('deduplicates mixed string and API filenames and returns stable order', () => {
  const input = {
    title: 'fix: recover from errors',
    isPullRequest: true,
    files: [
      'crates/cli/src/main.rs',
      { filename: 'crates/cli/src/lib.rs' },
      'crates/cli/src/main.rs'
    ]
  }
  assert.deepEqual(inferLabels(input), sorted(['type: bug', 'area: cli', 'lang: rust']))
  assert.deepEqual(inferLabels({ ...input, files: [...input.files].reverse() }), inferLabels(input))
})

test('pull request validation prose does not infer unrelated labels', () => {
  const input = {
    title: 'fix: recover from errors',
    isPullRequest: true,
    files: ['crates/cli/src/main.rs']
  }
  assert.deepEqual(
    inferLabels({ ...input, body: 'Built the IDE, checked the VS Code extension and Rust WASM.' }),
    inferLabels(input)
  )
})

function harness(item, { files = [], available = [] } = {}) {
  const calls = { get: [], paginate: [], add: [], info: [], warning: [] }
  const github = {
    rest: {
      issues: {
        get: async options => {
          calls.get.push(options)
          return {
            data: {
              number: 42,
              state: 'open',
              title: '',
              body: '',
              labels: [],
              user: { login: 'contributor' },
              ...item
            }
          }
        },
        listLabelsForRepo() {},
        addLabels: async options => {
          calls.add.push(options)
        }
      },
      pulls: { listFiles() {} }
    },
    paginate: async (endpoint, options) => {
      calls.paginate.push({ endpoint, options })
      if (endpoint === github.rest.pulls.listFiles) return files
      if (endpoint === github.rest.issues.listLabelsForRepo)
        return available.map(name => ({ name }))
      assert.fail('unexpected pagination endpoint')
    }
  }
  const context = {
    repo: { owner: 'solvedDev', repo: 'salp' },
    eventName: item.pull_request ? 'pull_request_target' : 'issues',
    payload: item.pull_request ? { pull_request: { number: 42 } } : { issue: { number: 42 } }
  }
  const core = {
    info: message => calls.info.push(message),
    warning: message => calls.warning.push(message)
  }
  return { github, context, core, calls }
}

test('handler fetches current labels and skips an empty addition', async () => {
  const setup = harness(
    { title: 'fix: recover from errors', labels: [{ name: 'type: bug' }, 'contrib: help wanted'] },
    {
      available: ['type: bug', 'contrib: help wanted']
    }
  )
  await labelGithubItem(setup)
  assert.deepEqual(setup.calls.get, [{ owner: 'solvedDev', repo: 'salp', issue_number: 42 }])
  assert.deepEqual(setup.calls.add, [])
})

test('handler preserves a manually selected type while adding known file labels', async () => {
  const setup = harness(
    {
      title: 'fix: recover from errors',
      labels: [{ name: 'type: feature' }, { name: 'contrib: help wanted' }],
      pull_request: { url: 'https://api.github.com/repos/solvedDev/salp/pulls/42' }
    },
    {
      files: [{ filename: 'crates/cli/src/main.rs' }],
      available: ['type: feature', 'type: bug', 'area: cli', 'lang: rust', 'contrib: help wanted']
    }
  )
  await labelGithubItem(setup)
  assert.equal(setup.calls.add.length, 1)
  assert.deepEqual(setup.calls.add[0], {
    owner: 'solvedDev',
    repo: 'salp',
    issue_number: 42,
    labels: sorted(['area: cli', 'lang: rust'])
  })
  assert.ok(
    setup.calls.paginate.some(
      call =>
        call.endpoint === setup.github.rest.pulls.listFiles &&
        call.options.owner === 'solvedDev' &&
        call.options.repo === 'salp' &&
        call.options.pull_number === 42
    )
  )
  assert.ok(
    setup.calls.paginate.some(call => call.endpoint === setup.github.rest.issues.listLabelsForRepo)
  )
})

test('handler adds only labels already present in the repository taxonomy', async () => {
  const setup = harness(
    {
      title: 'fix: recover from errors',
      pull_request: { url: 'https://api.github.com/repos/solvedDev/salp/pulls/42' }
    },
    {
      files: [{ filename: 'crates/cli/src/main.rs' }],
      available: ['type: bug']
    }
  )
  await labelGithubItem(setup)
  assert.deepEqual(setup.calls.add, [
    { owner: 'solvedDev', repo: 'salp', issue_number: 42, labels: ['type: bug'] }
  ])
  assert.equal(setup.calls.warning.length, 2)
})

test('dispatch accepts a positive number and uses freshly fetched issue metadata', async () => {
  const setup = harness({ title: 'fix: recover from errors' }, { available: ['type: bug'] })
  setup.context.eventName = 'workflow_dispatch'
  setup.context.payload = { inputs: { number: '123' } }
  await labelGithubItem(setup)
  assert.deepEqual(setup.calls.get, [{ owner: 'solvedDev', repo: 'salp', issue_number: 123 }])
  assert.deepEqual(setup.calls.add, [
    { owner: 'solvedDev', repo: 'salp', issue_number: 123, labels: ['type: bug'] }
  ])
})

test('dispatch rejects invalid or unsafe numbers before calling GitHub', async () => {
  for (const number of [
    undefined,
    '',
    '0',
    '-1',
    '1.5',
    '1e3',
    '1; echo unsafe',
    '9007199254740992'
  ]) {
    const setup = harness({ title: 'fix: recover from errors' }, { available: ['type: bug'] })
    setup.context.eventName = 'workflow_dispatch'
    setup.context.payload = { inputs: { number } }
    await assert.rejects(labelGithubItem(setup), /number|range/)
    assert.deepEqual(setup.calls.get, [])
    assert.deepEqual(setup.calls.paginate, [])
    assert.deepEqual(setup.calls.add, [])
  }
})

test('closed items are skipped before fetching files or writing labels', async () => {
  const setup = harness(
    {
      title: 'fix: recover from errors',
      state: 'closed',
      pull_request: { url: 'https://api.github.com/repos/solvedDev/salp/pulls/42' }
    },
    { available: ['type: bug'] }
  )
  await labelGithubItem(setup)
  assert.equal(setup.calls.get.length, 1)
  assert.deepEqual(setup.calls.paginate, [])
  assert.deepEqual(setup.calls.add, [])
})

test('handler consumes paginated PR files beyond the first hundred', async () => {
  const files = Array.from({ length: 100 }, (_, index) => ({
    filename: `assets/fixture-${index}.json`
  }))
  files.push({ filename: 'crates/cli/src/main.rs' })
  const setup = harness(
    {
      title: 'Update behavior',
      pull_request: { url: 'https://api.github.com/repos/solvedDev/salp/pulls/42' }
    },
    { files, available: ['area: cli', 'lang: rust'] }
  )
  await labelGithubItem(setup)
  assert.deepEqual(setup.calls.add, [
    {
      owner: 'solvedDev',
      repo: 'salp',
      issue_number: 42,
      labels: sorted(['area: cli', 'lang: rust'])
    }
  ])
  assert.deepEqual(
    setup.calls.paginate.find(call => call.endpoint === setup.github.rest.pulls.listFiles).options,
    {
      owner: 'solvedDev',
      repo: 'salp',
      pull_number: 42,
      per_page: 100
    }
  )
})

for (const stage of ['get', 'files', 'repository labels', 'add']) {
  test(`handler surfaces a GitHub API rejection while fetching ${stage}`, async () => {
    const setup = harness(
      {
        title: 'fix: recover from errors',
        pull_request: { url: 'https://api.github.com/repos/solvedDev/salp/pulls/42' }
      },
      { files: ['crates/cli/src/main.rs'], available: ['type: bug', 'area: cli', 'lang: rust'] }
    )
    const failure = new Error(`GitHub rejected ${stage}`)
    if (stage === 'get')
      setup.github.rest.issues.get = async () => {
        throw failure
      }
    else if (stage === 'add')
      setup.github.rest.issues.addLabels = async () => {
        throw failure
      }
    else {
      const paginate = setup.github.paginate
      setup.github.paginate = async (endpoint, options) => {
        if (
          (stage === 'files' && endpoint === setup.github.rest.pulls.listFiles) ||
          (stage === 'repository labels' && endpoint === setup.github.rest.issues.listLabelsForRepo)
        )
          throw failure
        return paginate(endpoint, options)
      }
    }
    await assert.rejects(labelGithubItem(setup), error => error === failure)
    assert.deepEqual(setup.calls.add, [])
  })
}
