import { open } from 'acde:open'
import { window as appWindow } from 'acde:window'

const zh = navigator.language?.toLowerCase().startsWith('zh')
const combo = 'ctrl+shift+n'
const newWindow = async () => {
  try {
    await open('huly', null, { newWindow: true })
  } catch (error) {
    alert((zh ? '无法打开 Huly 新窗口：' : 'Could not open another Huly window: ') + error.message)
  }
}

appWindow.setMenus([{ id: 'file', label: zh ? '文件' : 'File', items: [
  { id: 'new-window', label: zh ? '新建窗口' : 'New Window', shortcut: combo, onSelect: newWindow },
] }])
document.addEventListener('keydown', event => {
  if (event.defaultPrevented || event.repeat || !event.ctrlKey || !event.shiftKey ||
      event.altKey || event.metaKey || event.key.toLowerCase() !== 'n') return
  event.preventDefault()
  void newWindow()
})
