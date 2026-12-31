const captions = new Map([
  ['Selecting all', '全选'],
  ['Copying to clipboard', '复制到剪贴板'],
  ['Cutting to clipboard', '剪切到剪贴板'],
  ['Pasting clipboard', '粘贴'],
  ['Scrolling to top', '返回顶部'],
  ['Scrolling to bottom', '前往底部'],
  ['Scrolling down timeline', '向下滚动'],
  ['Scrolling back up', '向上滚动'],
  ['Scrolling right', '向右滚动'],
  ['Scrolling left', '向左滚动'],
]);
const actions = new Map([
  ['Clicking', '点击'],
  ['Double-clicking', '双击'],
  ['Right-clicking', '右键点击'],
  ['Hovering over', '悬停'],
  ['Focusing', '聚焦'],
  ['Dragging', '拖动'],
  ['Filling', '填写'],
  ['Typing', '输入'],
  ['Scrolling', '滚动'],
]);
const controls = new Map([
  ['link', '链接'],
  ['image', '图片'],
  ['text box', '文本框'],
  ['dropdown', '下拉框'],
  ['button', '按钮'],
  ['search box', '搜索框'],
  ['email field', '邮箱栏'],
  ['password field', '密码栏'],
  ['checkbox', '复选框'],
  ['radio button', '单选框'],
  ['input', '输入框'],
  ['tab', '标签页'],
  ['option', '选项'],
  ['menuitem', '菜单项'],
  ['switch', '开关'],
]);

export function localizeCursorNote(note: string, chinese: boolean): string {
  if (!chinese) return note;
  const exact = captions.get(note);
  if (exact) return exact;
  const split = note.indexOf(' "');
  const labeled = split >= 0 && note.endsWith('"');
  const prefix = labeled ? note.slice(0, split) : note;
  for (const [verb, action] of actions) {
    if (prefix !== verb && !prefix.startsWith(verb + ' ')) continue;
    const kind = prefix.slice(verb.length).trim();
    if (kind && !controls.has(kind)) return note;
    return (
      action + (labeled ? '「' + note.slice(split + 2, -1) + '」' : (controls.get(kind) ?? ''))
    );
  }
  return note;
}

export function retrySymbols(): string {
  const pool = Array.from('@#%&*');
  const count = Math.random() < 0.5 ? 3 : 4;
  return Array.from(
    { length: count },
    () => pool.splice(Math.floor(Math.random() * pool.length), 1)[0],
  ).join('');
}
