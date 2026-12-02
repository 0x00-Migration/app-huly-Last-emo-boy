// On Dopame OS the compositor exposes the outer surface as a native window;
// the matching app renderer is separately named huly#N. The SDK AppWindow
// locator queries only the outer tree. Read the real DOM in the named page
// and send all actions to the real renderer using the SDK's native input.
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (probe, timeout, message) => {
  for (const end = Date.now() + timeout; ; await pause(150)) {
    try {
      const result = await probe()
      if (result) return result
    } catch (error) {
      // Crossing from the window's entry document to its restored Huly route
      // invalidates that read. Query the required element in the new page.
      if (!String(error.message).includes('the page went away')) throw error
    }
    if (Date.now() > end) throw new Error(message)
  }
}

function readDom(steps, op) {
  const text = value => String(value ?? '').replace(/\s+/g, ' ').trim()
  const visible = e => e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().height > 0 &&
    getComputedStyle(e).visibility !== 'hidden'
  const query = (root, pipeline) => {
    let result = [root]
    for (const [kind, value, option] of pipeline) {
      if (kind === 'nth') { result = result.slice(value, value + 1); continue }
      if (kind === 'has') { result = result.filter(e => query(e, value).length > 0); continue }
      if (kind === 'hasText') { result = result.filter(e => text(e.textContent).includes(value)); continue }
      const selector = kind === 'role' ? ({button:'button,[role="button"]',link:'a[href],[role="link"]'}[value]) :
        kind === 'text' ? '*' : kind === 'placeholder' ? '[placeholder]' : value
      result = result.flatMap(e => Array.from(e.querySelectorAll(selector)))
      if (kind === 'role') result = result.filter(e => {
        const name = text(e.getAttribute('aria-label') || e.innerText || e.title)
        return option.exact ? name === option.name : name.includes(option.name)
      })
      if (kind === 'placeholder') result = result.filter(e => e.placeholder === value)
      if (kind === 'text') result = result.filter(e => text(e.textContent) === value &&
        !Array.from(e.children).some(c => text(c.textContent) === value))
    }
    return result
  }
  const nodes = query(document, steps)
  if (op === 'count') return nodes.length
  const element = nodes.find(visible)
  if (!element) return null
  if (op === 'focused') return element === document.activeElement
  if (op === 'point') {
    element.scrollIntoView({block:'nearest',inline:'nearest'})
    const box = element.getBoundingClientRect()
    // In a rich editor the paragraph box is much wider than its text. A
    // pointer on the blank portion focuses it without placing a text caret.
    const t = element.firstChild
    if (element.tagName === 'P' && t?.nodeType === Node.TEXT_NODE && t.length) {
      const end = document.createRange()
      end.setStart(t,t.length-1)
      end.setEnd(t,t.length)
      const r = end.getBoundingClientRect()
      return { x:r.right-0.4, y:r.y+r.height/2, viewportHeight:innerHeight }
    }
    // A blank ProseMirror editor can have hundreds of empty pixels below its
    // first paragraph. Click the actual first line, not the blank space.
    const y = element.isContentEditable ? Math.min(box.height / 2, 8) : box.height / 2
    return { x:box.x+box.width/2, y:box.y+y, viewportHeight:innerHeight }
  }
  return { value:element.value, text:text(element.innerText), editable:element.isContentEditable ||
    (!element.readOnly && !element.disabled && element.matches('input,textarea')) }
}

class GuestTarget {
  constructor(win, steps = []) { this.win=win; this.steps=steps }
  next(...step) { return new GuestTarget(this.win ?? this, [...this.steps, step]) }
  locator(css) { return this.next('css', css) }
  getByRole(role,options) { return this.next('role',role,options) }
  getByText(text) { return this.next('text',text) }
  getByPlaceholder(value) { return this.next('placeholder',value) }
  filter({hasText,has}) { return has ? this.next('has',has.steps) : this.next('hasText',hasText) }
  nth(n) { return this.next('nth',n) }
  first() { return this.nth(0) }
  read(op) { return this.win.evaluate('(' + readDom + ')(' + JSON.stringify(this.steps) + ',' + JSON.stringify(op) + ')') }
  async isVisible() { return Boolean(await this.read('state')) }
  async point() {
    const p=await until(()=>this.read('point'),5000,'No visible target: '+JSON.stringify(this.steps))
    // Native input includes window decorations; DOM client coordinates do not.
    return { x:p.x, y:p.y+(await this.win.info()).rect[3]-p.viewportHeight }
  }
  async hover() { return this.win.input([{type:'move',...await this.point()}]) }
  async click() { const p=await this.point(); return this.win.input(['move','down','up'].map(type=>({type,...p}))) }
  async type(text) { await this.win.input([{type:'text',text}]) }
  async fill(text) {
    // Spotlight focuses its own search box. Clicking again can move focus to
    // the result list as the popup changes size under a stationary pointer.
    if (!await this.read('focused')) await this.click()
    await this.win.input([{type:'keydown',key:'Control'},{type:'keydown',key:'a'},{type:'keyup',key:'a'},
      {type:'keyup',key:'Control'},{type:'keydown',key:'Backspace'},{type:'keyup',key:'Backspace'},
      ...(text ? [{type:'text',text}] : [])])
    await until(async()=>{const v=await this.read('state');return v && (v.value ?? v.text) === text},5000,
      'Input did not reach '+JSON.stringify(this.steps))
  }
  async dragTo(target) {
    const a=await this.point(), b=await target.point()
    const move=Array.from({length:14},(_,i)=>({type:'move',x:a.x+(b.x-a.x)*(i+1)/14,y:a.y+(b.y-a.y)*(i+1)/14}))
    await this.win.input([{type:'move',...a},{type:'down',...a},{type:'wait',ms:100},...move,{type:'wait',ms:100},{type:'up',...b}])
  }
  waitFor({state,timeout}) {return until(async()=>await this.isVisible()===(state==='visible'),timeout,'Target is not '+state)}
}

export function guestExpect(target) {
  const check=(probe,why,options={})=>until(probe,options.timeout??5000,'Expected '+why+' for '+JSON.stringify(target.steps))
  return {
    toBeVisible:o=>check(()=>target.isVisible(),'visible',o),
    toBeHidden:o=>check(async()=>!await target.isVisible(),'hidden',o),
    toBeEditable:o=>check(async()=>(await target.read('state'))?.editable,'editable',o),
    toHaveCount:(n,o)=>check(async()=>await target.read('count')===n,'count '+n,o),
    toHaveValue:(v,o)=>check(async()=>(await target.read('state'))?.value===v,'value '+v,o),
    toContainText:(t,o)=>check(async()=>(await target.read('state'))?.text.includes(t),'text '+t,o)
  }
}

export class GuestWindow extends GuestTarget {
  constructor(session, native, page, pid) { super(null);this.session=session;this.native=native;this.page=page;this.pid=pid;this.win=this }
  evaluate(code) { return this.session.evaluate(this.page.name,code) }
  async input(events) {
    if (!(await this.info()).focus) {
      await this.native.focus()
      await until(async () => (await this.info()).focus, 5000, 'Huly window did not receive focus')
    }
    return this.session.input(this.page.name,events)
  }
  reload() { return this.session.reload(this.page.name) }
  async screenshot({path}) {
    await this.evaluate('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))')
    return this.session.screenshot(this.page.name,{path})
  }
  async info() {
    let row = await this.native.find()
    if (!row && this.pid) {
      // Navigating the same OS app process can replace its compositor surface.
      row = (await this.session.windows()).find(w => w.app === 'huly' && w.pid === this.pid)
      if (row) this.native = this.session.window({id:row.id})
    }
    if (!row) throw new Error('The Huly window no longer exists')
    this.pid = row.pid
    return row
  }
  async newWindow() {
    const oldIds=(await this.session.windows()).map(w=>w.id)
    const oldPages=(await this.session.webs()).map(w=>w.name)
    await this.native.focus()
    // Choose Huly's File menu, then its New Window command.
    const clickDesktop = async expression => {
      const point = await until(() => this.session.evaluate('desktop', '(() => {const e = '+expression+
        '; if (!e) return null; const r=e.getBoundingClientRect(); return r.height ? {x:r.x+r.width/2,y:r.y+r.height/2}:null})()'),
        5_000, 'Huly New Window menu is unavailable')
      await this.session.input('desktop', ['move','down','up'].map(type => ({type,...point})))
    }
    const fileMenu = `[...document.querySelectorAll('button[data-menu]')].find(e=>
      /^m[0-9]+$/.test(e.dataset.menu) && /^(File|文件)$/.test(e.innerText.trim()))`
    if (await this.session.evaluate('desktop', 'Boolean(' + fileMenu + ')')) {
      await clickDesktop(fileMenu)
      await clickDesktop(`[...document.querySelectorAll('button,[role=menuitem]')].find(e=>
        /^(New Window|新建窗口)(\\s|$)/.test(e.innerText.trim()))`)
    } else {
      console.log('Huly File menu is absent in the desktop bar; using Ctrl+Shift+N')
      await this.input(['Control','Shift','n'].map(key => ({type:'keydown',key})).concat(
        ['n','Shift','Control'].map(key => ({type:'keyup',key}))))
    }
    const row=await until(async()=>(await this.session.windows()).find(w=>w.app==='huly'&&!oldIds.includes(w.id)),
      120_000,'New Window did not create a distinct Huly surface')
    const page=await until(async()=>(await this.session.webs()).find(w=>w.app==='huly'&&!oldPages.includes(w.name)),
      30_000,'New Window did not expose a distinct Huly renderer')
    return new GuestWindow(this.session,this.session.window({id:row.id}),page,row.pid)
  }
  static async first(session) {
    const rows=(await session.windows()).filter(w=>w.app==='huly')
    if (rows.length>1) throw new Error('Start the five workflows with a single Huly window')
    // The x86 guest took 126s to show its first frame on an empty install and
    // 292s when restoring a workspace under CPU contention. The renderer can
    // be registered for minutes before its OS window appears.
    const launchTimeout = 360_000
    let native
    if (rows.length) native = session.window({id:rows[0].id})
    else if ((await session.webs()).some(page=>page.app==='huly')) {
      const row = await until(async () => (await session.windows()).find(w=>w.app==='huly'),
        launchTimeout, 'The running Huly renderer did not present its first window')
      native = session.window({id:row.id})
    } else native = await session.open('huly',{timeout:launchTimeout})
    // In a compact window Huly collapses the navigator after every action.
    // Fill the desktop work area just as a user working on the board would.
    if ((await native.info()).state === 'normal') {
      await native.fill()
      await until(async () => (await native.info()).state === 'filled', 5000, 'Huly did not fill the work area')
    }
    const page=await until(async()=>(await session.webs()).find(w=>w.app==='huly'),30_000,'Huly renderer did not start')
    return new GuestWindow(session,native,page,(await native.info()).pid)
  }
}
