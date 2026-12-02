// Run on Linux x86_64 with the Dopame app package and the site's search/queue.
// The selectors correspond to Huly v0.7.426's own tests/sanity page objects.
const poll = async (test, timeout, why) => {
  const deadline = Date.now() + timeout
  while (!await test()) {
    if (Date.now() >= deadline) throw new Error(why)
    await new Promise(resolve => setTimeout(resolve, 300))
  }
}

export async function exerciseHuly({ app, acdev, expect, capture }) {
  if (!app) throw new Error('Huly must be opened as a Dopame app')
  const id = Date.now().toString(36)
  const workspace = 'Workspace ' + id
  const project = 'Release ' + id
  const issue = 'Ship installer ' + id
  const secondIssue = 'Review installer ' + id
  // This token is ONLY in the issue's description, not its title or URL.
  const searchTerm = 'moonstone' + id
  const doc = 'Shipping notes ' + id
  const teamspace = 'Editorial ' + id
  const message = 'Testing the release in ' + id
  const tracker = app.locator('button[id$="TrackerApplication"]')
  const openNavigator = async (item) => {
    const show = app.locator('[id="app-workbench:string:ShowMenu"]')
    if (!await item.isVisible() && await show.isVisible()) await show.click()
    await expect(item).toBeVisible()
  }

  // Navigate using Huly's real routes, without seeding login cookies or state.
  const route = (window) => window.evaluate('location.pathname + location.search + location.hash')
  const go = async (window, relative) => {
    if (await route(window) === relative) return
    // A managed window can restore the prior route from shared storage.
    // Schedule navigation after replying to the current document's driver.
    await window.evaluate('setTimeout(() => location.assign(' + JSON.stringify(relative) + '), 0); true')
  }
  const selectSpace = async (form, name) => {
    await form.locator('button[id="space.selector"]').click()
    await app.locator('div.selectPopup input').fill(name)
    await app.locator('div.selectPopup .list-item').filter({ hasText: name }).click()
  }

  // Wait on the normal app entry, not a direct login URL: the first launch
  // must itself move from service startup to the upstream Huly UI.
  const firstName = app.locator('input[name="given-name"]')
  const signupLink = app.getByRole('link', { name: 'Sign Up', exact: true })
  await poll(async () => {
    if (await firstName.isVisible() || await signupLink.isVisible()) return true
    const failure = await app.evaluate("document.querySelector('h1')?.textContent === 'Huly could not start' && document.querySelector('main')?.innerText")
    if (failure) throw new Error(failure)
    return false
  }, 120_000, 'Huly did not open its upstream account screen')
  if (!await firstName.isVisible()) await signupLink.click()
  await expect(firstName).toBeVisible()
  if (capture) await capture(app, 'signup')
  await firstName.fill('Release')
  await app.locator('input[name="family-name"]').fill('Tester')
  await app.locator('input[name="email"]').fill('huly-' + id + '@example.invalid')
  const passwords = app.locator('input[type="password"]')
  await expect(passwords).toHaveCount(2)
  await passwords.nth(0).fill('Test-' + id + '-P9!')
  await passwords.nth(1).fill('Test-' + id + '-P9!')
  await app.getByRole('button', { name: 'Sign Up', exact: true }).click()
  await expect(app.getByRole('button', { name: 'Create workspace' })).toBeVisible()
  await app.locator('input[type="text"]').first().fill(workspace)
  await app.locator('div.form-row.send button').click()
  await expect(tracker).toBeVisible({ timeout: 120_000 })
  console.log('PASS 1: signed up and entered a freshly provisioned workspace')

  await tracker.click()
  const projectsHeader = app.getByRole('button', { name: 'Your projects', exact: true })
  await openNavigator(projectsHeader)
  await projectsHeader.hover()
  await app.locator('#tree-projects').click()
  await app.locator('#project-title input').fill(project)
  await app.locator('#project-identifier input').fill('D' + id.slice(-4).toUpperCase())
  await app.locator('form[id="tracker:string:NewProject"] button[type="submit"]').click()
  const projectNav = app.locator('div.hulyNavGroup-container.nested').filter({ hasText: project })
  await openNavigator(projectNav)
  await projectNav.getByRole('button', { name: 'Issues', exact: true }).click()
  await app.locator('label[data-id="tab-all"]').click()
  for (const [title, description] of [[issue, searchTerm], [secondIssue, 'Check the release notes']]) {
    const newIssue = app.locator('#tracker-string-NewIssue')
    await openNavigator(newIssue)
    await newIssue.click()
    const form = app.locator('form[id="tracker:string:NewIssue"]')
    await expect(form.locator('button[id="space.selector"]')).toContainText(project)
    await form.locator('input[type="text"]').fill(title)
    await form.locator('div.tiptap').fill(description)
    // The live board renders groups with cards. Put one issue in each of two
    // statuses so the target column exists even in an empty workspace.
    await form.locator('#status-editor button').click()
    await app.locator('.selectPopup .menu-item').filter({ hasText: title === issue ? 'Backlog' : 'Todo' }).click()
    await form.getByRole('button', { name: 'Create issue', exact: true }).click()
    // The first issue wakes the real collaborator to store its description.
    await expect(form).toBeHidden({ timeout: 120_000 })
  }
  await app.locator('label[data-view*="Board"]').click()
  const card = app.locator('.card-container[draggable="true"]').filter({ hasText: issue })
  await expect(card).toBeVisible()
  const destination = app.locator('.panel-container').filter({ has: app.getByText('Todo', { exact: true }) })
  await expect(destination).toBeVisible()
  await expect(destination.locator('.card-container').filter({ hasText: issue })).toHaveCount(0)
  await card.dragTo(destination)
  await expect(destination.locator('.card-container').filter({ hasText: issue })).toBeVisible({ timeout: 30_000 })
  // Reopen the same board in a separate desktop process and read back both
  // cards rather than trusting an optimistic move in the originating window.
  const boardRoute = await route(app)
  let other
  if (app.newWindow) other = await app.newWindow()
  else {
    const existing = (await acdev.windows()).map(w => w.id)
    await app.keyboard.press('Control+Shift+n')
    await poll(async () => {
      const row = (await acdev.windows()).find(w => w.app === 'huly' && !existing.includes(w.id))
      if (row) other = acdev.window({ id: row.id })
      return Boolean(other)
    }, 30_000, 'New Window did not create a distinct Huly window')
  }
  const [firstWindow, secondWindow] = await Promise.all([app.info(), other.info()])
  if (firstWindow.id === secondWindow.id) throw new Error('Expected two distinct Dopame windows')
  console.log('Huly windows: ' + firstWindow.id + ' and ' + secondWindow.id)
  await go(other, boardRoute)
  const saved = other.locator('.panel-container').filter({has:other.getByText('Todo',{exact:true})})
  await poll(async () => {
    if (await saved.locator('.card-container').filter({hasText:issue}).isVisible() &&
        await saved.locator('.card-container').filter({hasText:secondIssue}).isVisible()) return true
    if (await other.locator('label[data-view*="Board"]').isVisible() &&
        await other.getByText(issue, {exact:true}).isVisible() && !await other.locator('.card-container').isVisible())
      await other.locator('label[data-view*="Board"]').click()
    return false
  }, 120_000, 'New Huly window did not restore the saved board status')
  if (capture) await capture(other, 'tracker-board')
  console.log('PASS 2: created a project and two issues, dragged one card and retained its new status')

  await app.locator('#statusbar-search').click()
  const globalSearch = app.locator('input.actionsInput')
  const result = app.locator('.actionsSearchItem').filter({ hasText: issue })
  // Indexing is asynchronous; refresh the actual Spotlight query, not the page
  // or an in-memory board filter. A disappeared result is never counted as a pass.
  await poll(async () => {
    await globalSearch.fill('')
    await globalSearch.fill(searchTerm)
    return result.waitFor({ state: 'visible', timeout: 2000 }).then(() => true, () => false)
  }, 60_000, 'Global full-text index never found the issue by its description')
  if (capture) await capture(app, 'full-text-result')
  await result.click()
  await expect(app.getByPlaceholder('Issue title')).toHaveValue(issue)
  // Huly loads the issue title before its separately stored collaborative description.
  await expect(app.locator('div.tiptap').filter({ hasText: searchTerm })).toBeVisible({ timeout: 30_000 })
  console.log('PASS 5: global full-text lookup of a description-only term opened the matching issue')

  await app.locator('button[id$="document:string:DocumentApplication"]').click()
  const teamspacesHeader = app.locator('button.hulyNavGroup-header').filter({ hasText: 'Teamspaces' })
  await openNavigator(teamspacesHeader)
  await teamspacesHeader.hover()
  await app.locator('#tree-teamspaces').click()
  const newSpace = app.locator('form[id="document:string:NewTeamspace"]')
  await newSpace.locator('#teamspace-title input').fill(teamspace)
  await newSpace.locator('button[type="submit"]').click()
  await expect(newSpace).toBeHidden()
  await app.locator('div[data-float="navigator"] #document-string-CreateDocument').click()
  const newDoc = app.locator('form[id="document:string:CreateDocument"]')
  await newDoc.locator('input').fill(doc)
  await selectSpace(newDoc, teamspace)
  await newDoc.locator('button[type="submit"]').click()
  await app.locator('button.hulyNavItem-container').filter({ hasText: doc }).click()
  const editor = app.locator('div.textInput div.tiptap')
  await expect(editor).toBeEditable({ timeout: 30_000 })
  const documentRoute = await route(app)
  await go(other, documentRoute)
  const otherEditor = other.locator('div.textInput div.tiptap')
  await expect(otherEditor).toBeEditable({ timeout: 120_000 })
  await editor.fill('First draft ' + id)
  await expect(otherEditor).toContainText('First draft ' + id)
  await otherEditor.locator('p').first().click()
  await otherEditor.type(' Reviewed ' + id)
  await expect(editor).toContainText('First draft ' + id)
  await expect(editor).toContainText('Reviewed ' + id)
  await other.reload()
  await expect(otherEditor).toContainText('First draft ' + id, { timeout: 120_000 })
  await expect(otherEditor).toContainText('Reviewed ' + id)
  if (capture) await capture(other, 'collaborative-document')
  console.log('PASS 3: edits propagated both ways between native windows and survived reload')

  await app.locator('button[id$="ApplicationLabelChunter"]').click()
  const general = app.getByRole('button', { name: 'general', exact: true })
  await openNavigator(general)
  await general.click()
  const chatInput = app.locator('div.text-editor-view')
  await expect(chatInput).toBeEditable()
  await go(other, await route(app))
  await expect(other.getByText('General Channel', { exact: true })).toBeVisible({ timeout: 120_000 })
  await expect(other.locator('div.text-editor-view')).toBeEditable()
  await chatInput.fill(message)
  await app.locator('button').filter({ has: app.locator('g#Send') }).click()
  await expect(other.locator('.hulyComponent .activityMessage').filter({ hasText: message })).toBeVisible()
  const reply = 'Acknowledged ' + id
  await other.locator('div.text-editor-view').fill(reply)
  await other.locator('button').filter({ has: other.locator('g#Send') }).click()
  await expect(app.locator('.hulyComponent .activityMessage').filter({ hasText: reply })).toBeVisible()
  if (capture) await capture(app, 'live-channel')
  console.log('PASS 4: channel message and reply arrived in opposite windows without reload')
}
