import { open } from 'acde:open'
import { window as appWindow } from 'acde:window'

const zh = navigator.language?.toLowerCase().startsWith('zh')
const combo = 'ctrl+shift+n'
const newWindow = async () => {
  try {
    await open('huly', { kind: 'new-window' })
  } catch (error) {
    alert((zh ? '无法打开 Huly 新窗口：' : 'Could not open another Huly window: ') + error.message)
  }
}

appWindow.setMenus([{ id: 'window', label: zh ? '窗口' : 'Window', items: [
  { id: 'new-window', label: zh ? '新建窗口' : 'New Window', shortcut: combo, onSelect: newWindow },
] }])
appWindow.shortcut(combo)
appWindow.on('shortcut', ({ key }) => { if (key === combo) void newWindow() })
