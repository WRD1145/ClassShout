/* ==========================================================================
   控制台前端。所有数据都来自服务器自身的接口，页面本身不含任何业务逻辑。
   ========================================================================== */

let authToken = null;
let currentUser = null;
let serverUpdatePageUrl = '';

/* ---------- 基础请求 ---------- */

async function api(path, options = {}) {
  const headers = Object.assign({}, options.headers || {});
  if (authToken) headers['X-Auth-Token'] = authToken;
  if (options.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';

  const response = await fetch(path, Object.assign({}, options, { headers }));
  if (response.status === 401) {
    // 令牌失效就退回登录页，而不是让每个操作各自报错
    showLogin();
    throw new Error('会话已失效，请重新登录。');
  }
  return response;
}

async function apiJson(path, options) {
  const response = await api(path, options);
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

/* ---------- 提示 ---------- */

function toast(message) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = message;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 2600);
}

function setBanner(id, message, kind) {
  const el = document.getElementById(id);
  if (!message) { el.className = 'hidden'; clearNode(el); return; }
  el.className = 'banner ' + (kind || 'error');
  el.textContent = message;
}

/// 把几行文字逐条摆出来的横幅（见 submitTeacherCall）。
///
/// 仍然只接受纯文本数组：内容一律走 textContent，不拼 HTML 字符串。
function setBannerLines(id, message, lines) {
  const el = document.getElementById(id);
  if (!message && (!lines || lines.length === 0)) { el.className = 'hidden'; clearNode(el); return; }
  el.className = 'banner ok';
  clearNode(el);
  el.appendChild(document.createTextNode(message || ''));
  if (lines && lines.length > 0) {
    const preview = make('div', { className: 'call-preview' });
    for (const line of lines) preview.appendChild(make('div', { text: line }));
    el.appendChild(preview);
  }
}

function clearNode(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

/// 创建元素并把文本/属性直接写进 DOM，不经过 HTML 解析。
function make(tag, options = {}, children = []) {
  const node = document.createElement(tag);
  if (options.className) node.className = options.className;
  if (options.text !== undefined && options.text !== null) node.textContent = String(options.text);
  if (options.attrs) {
    for (const [name, value] of Object.entries(options.attrs)) {
      if (value !== undefined && value !== null) node.setAttribute(name, String(value));
    }
  }
  for (const child of children) {
    if (child === null || child === undefined) continue;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

/* ---------- 登录 ---------- */

async function doLogin() {
  const account = document.getElementById('account').value.trim();
  const password = document.getElementById('password').value;
  setBanner('loginError', '');

  if (!account || !password) {
    setBanner('loginError', '请填写账号与口令。');
    return;
  }

  try {
    const result = await apiJson('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ account, password })
    });

    if (!result || !result.ok) {
      const message = (result && result.error) || '登录失败。';
      setBanner('loginError', message);

      // 控制台只接受管理员账号，而"这个账号还不存在"是登录失败最常见的原因：
      // 老师账号是在教师端 APP 上自己注册的，管理员账号则由服务器首次启动时生成。
      // 与其让人对着"账号或口令不正确"发呆，不如直接告诉他下一步该做什么。
      //
      // 说明一句取舍：服务端刻意不区分"账号不存在"与"口令错误"（那样可以被用来
      // 枚举账号）。这里只在控制台这一侧、对那句合并后的提示给出行动建议，
      // 并没有把服务端变成账号探测器。
      if (message.indexOf('账号或口令不正确') >= 0) {
        showOverlay('loginHelpOverlay');
      }

      return;
    }

    authToken = result.token;
    currentUser = result.user;
    sessionStorage.setItem('classshout_token', authToken);

    // 管理员进控制台，老师进"给自己班喊话"那一页 —— 两边共用同一个登录入口
    if (currentUser && currentUser.isAdmin) {
      await enterConsole();
    } else {
      await enterTeacherView();
    }
  } catch (e) {
    setBanner('loginError', '无法连接服务器：' + e.message);
  }
}

async function doLogout() {
  try { await api('/api/auth/logout', { method: 'POST' }); } catch (e) { /* 忽略 */ }

  // 回复与它们的长轮询都只属于这次登录：换个人登进来不该看见上一个人班里的回复
  resetReplyPanel();

  authToken = null;
  currentUser = null;
  sessionStorage.removeItem('classshout_token');
  showLogin();
}

function showLogin() {
  authToken = null;
  document.getElementById('consoleView').classList.add('hidden');
  document.getElementById('teacherView').classList.add('hidden');
  document.getElementById('loginView').classList.remove('hidden');
}

async function enterConsole() {
  document.getElementById('loginView').classList.add('hidden');
  document.getElementById('teacherView').classList.add('hidden');
  document.getElementById('consoleView').classList.remove('hidden');
  document.getElementById('whoami').textContent =
    (currentUser ? currentUser.displayName : '?') +
    (currentUser && currentUser.username ? '（' + currentUser.username + '）' : '');

  await loadOverview();
  await loadClassrooms();
  await loadUsers();
  await loadBindings();
  await loadTelemetrySetting();
}

/* ---------- 老师视图 ---------- */

// 老师勾了哪几个班（key 是 UUID）。刷新列表时保留选择，
// 否则每次刷新都要重新勾一遍。
let teacherSelection = {};

// 老师能喊话的班级（/api/teacher/classrooms 的那份）。名单选择框与班主任那一块都要读它。
let teacherClassrooms = [];

// 名单是"按班"的一份数据，所以"现在在看哪个班"必须先定下来。
// 空串表示还没选（一个班都没有的账号就是这种状态）。
let rosterClassroomUuid = '';

async function enterTeacherView() {
  document.getElementById('loginView').classList.add('hidden');
  document.getElementById('consoleView').classList.add('hidden');
  document.getElementById('teacherView').classList.remove('hidden');

  document.getElementById('teacherWhoami').textContent =
    (currentUser ? currentUser.displayName : '?') +
    (currentUser && currentUser.subject ? '（' + currentUser.subject + '）' : '') +
    ' · 老师';

  setBanner('teacherError', '');
  setBanner('teacherResult', '');
  setBanner('callError', '');
  setBanner('callResult', '');
  setBanner('rosterError', '');
  setBanner('rosterResult', '');
  setBanner('headError', '');
  setBanner('headResult', '');

  // 回复面板先把内存里那几条画出来：这一页是它们唯一的去处（服务器不存历史），
  // 换一次视图就得重画，否则列表会空着等第一条新回复
  initReplyPanel();

  // 班级列表要先拿到：名单那一块的班级选择框就是用它填的，
  // 而名单与呼叫又都跟着"选中的那个班"走
  await loadTeacherClassrooms();
  await loadTeacherRoster();
  await loadHeadTeacherSection();
}

/* ---------- 展示参数 ---------- */

// 与 App 里"这条怎么显示"那四个选项同一套取值（见 Core 的 ShoutDisplayOptions）。
// 空字符串表示"没指定"，由教室端用自己的默认值 —— 不填就不发送这个字段。
function readDisplayParams() {
  const display = document.getElementById('teacherDisplay').value;
  const fontSize = document.getElementById('teacherFontSize').value;
  const hold = document.getElementById('teacherHold').value;

  const params = {
    speak: document.getElementById('teacherSpeak').checked,
    interrupt: document.getElementById('teacherInterrupt').checked,
  };

  if (display) {
    params.display = display;
  }

  if (fontSize) {
    params.fontSize = fontSize;
  }

  const holdMs = parseInt(hold, 10);
  if (!isNaN(holdMs)) {
    params.holdMs = holdMs;
  }

  return params;
}

async function loadTeacherClassrooms() {
  const host = document.getElementById('teacherClassrooms');
  const list = await apiJson('/api/teacher/classrooms');

  // 这份列表不止这一块要用：名单那一块的班级选择框、以及「我的班级」那块
  // （它要据此把"已经认识的老师"认出来）都读它，所以存一份下来，别各拉各的。
  teacherClassrooms = list || [];
  renderRosterClassroomPicker();

  if (!list || list.length === 0) {
    clearNode(host);
    host.appendChild(make('div', {
      className: 'empty',
      text: '管理员还没有把班级授权给你。让管理员在控制台的「教室」页点「授权给老师」，' +
        '或者用分享链接把班级加到你的账号下。'
    }));
    return;
  }

  const table = make('table', {}, [
    make('thead', {}, [
      make('tr', {}, [
        make('th'),
        make('th', { text: '班级' }),
        make('th', { text: '状态' }),
        make('th', { text: '最近活动' })
      ])
    ])
  ]);
  const tbody = make('tbody');
  for (const c of list) {
    const input = make('input', { attrs: { type: 'checkbox', 'data-teacher-classroom': c.uuid } });
    input.checked = !!teacherSelection[c.uuid];
    const status = c.online
      ? make('span', { className: 'chip ok', text: '在线' })
      : make('span', { className: 'chip', text: '离线' });
    tbody.appendChild(make('tr', {}, [
      make('td', {}, [input]),
      make('td', { text: c.name }),
      make('td', {}, [status]),
      make('td', { text: fmtTime(c.lastSeenAt) })
    ]));
  }
  table.appendChild(tbody);
  clearNode(host);
  host.appendChild(table);

  // 勾选状态记在 teacherSelection 里：列表一重建，勾过的还在
  host.querySelectorAll('input[data-teacher-classroom]').forEach(input => {
    input.addEventListener('change', () => {
      teacherSelection[input.dataset.teacherClassroom] = input.checked;

      // 勾上哪个班就收哪个班的回复（见「教室回复」那一块的长轮询）
      syncReplyWatchers();
    });
  });

  // 列表重建之后按当前勾选对齐长轮询：新勾上的开一条，取消掉的停掉
  syncReplyWatchers();
}

function setTeacherSelection(value) {
  document.querySelectorAll('input[data-teacher-classroom]').forEach(input => {
    input.checked = value;
    teacherSelection[input.dataset.teacherClassroom] = value;
  });

  // 「全选 / 全不选」同样要跟着改订阅，否则勾上了却一条回复都收不到
  syncReplyWatchers();
}

function selectedTeacherTargets() {
  return Object.keys(teacherSelection).filter(uuid => teacherSelection[uuid]);
}

async function submitTeacherShout() {
  setBanner('teacherError', '');
  setBanner('teacherResult', '');

  const text = (document.getElementById('teacherText').value || '').trim();
  const targets = selectedTeacherTargets();

  if (!text) {
    setBanner('teacherError', '写一句要朗读的内容。');
    return;
  }

  if (targets.length === 0) {
    setBanner('teacherError', '至少勾一个班级。');
    return;
  }

  // 展示参数与 App 里那一套一致：不选"按教室端默认"时才把字段发上去
  const display = readDisplayParams();

  const result = await apiJson('/api/teacher/shout', {
    method: 'POST',
    body: JSON.stringify({
      targetUuids: targets,
      text: text,
      speak: display.speak,
      interrupt: display.interrupt,
      display: display.display,
      fontSize: display.fontSize,
      holdMs: display.holdMs
    })
  });

  if (!result || !result.ok) {
    // 一间都没发出去时，把逐间的原因摆出来（"没授权""教室没了"是两回事）
    const detail = result && result.results
      ? result.results.filter(r => !r.ok).map(r => r.classroomName + '：' + r.error).join('；')
      : '';

    setBanner('teacherError', ((result && result.message) || '发送失败。') + (detail ? ' ' + detail : ''));
    return;
  }

  setBanner('teacherResult', result.message);
  await loadTeacherClassrooms();
}

/* ---------- 呼叫（名单与模板由教师端同步上来） ---------- */

// 选中的学生（key 是学生 Id）。与学生名单一起刷新时保留勾选。
let callSelection = {};
let callRoster = null;

/// 名单那一块的班级选择框。
///
/// 名单按班隔离之后，"我在看哪个班的名单"必须先定下来 —— 所以这里保留老师上次选的班，
/// 而不是每次刷新都跳回第一个：他刚给二班录完名单，刷新一下跳到一班，很容易顺手把
/// 三班的学生传进二班。
function renderRosterClassroomPicker() {
  const select = document.getElementById('rosterClassroom');
  if (!select) return;

  const list = teacherClassrooms || [];

  if (list.length === 0) {
    // 一个班都没有时也要把选择框清干净：留着上一位老师选的班，比空着更糟
    rosterClassroomUuid = '';
    clearNode(select);
    select.appendChild(make('option', { text: '（还没有班级）', attrs: { value: '' } }));
    return;
  }

  if (!list.some(c => c.uuid === rosterClassroomUuid)) {
    rosterClassroomUuid = list[0].uuid;
  }

  // 强制名单的班直接标在名字后面：老师换班之前就该知道这个班能不能用自己那份名单
  clearNode(select);
  for (const c of list) {
    const option = make('option', {
      text: c.name + (c.rosterEnforced ? '（班主任强制名单）' : '')
    });
    option.value = c.uuid;
    option.selected = c.uuid === rosterClassroomUuid;
    select.appendChild(option);
  }
}

/// 换班就要换名单。
///
/// 勾过的学生也要一起丢掉：学生 Id 是"这个班那份名单里的 Id"，
/// 换班之后它们要么对不上，要么更糟 —— 正好撞上另一个班同 Id 的学生。
function switchRosterClassroom(uuid) {
  rosterClassroomUuid = uuid || '';
  callSelection = {};
  return loadTeacherRoster();
}

async function loadTeacherRoster() {
  const body = document.getElementById('callBody');
  const empty = document.getElementById('callEmpty');
  const list = document.getElementById('callStudents');
  const templateSelect = document.getElementById('callTemplate');

  // 名单按班隔离：带上当前选的班，服务器才知道该回哪一份，
  // 也才知道该不该让我上传自己的（这件事由服务器算，见下面的 renderRosterSource）
  const snapshot = await apiJson(rosterClassroomUuid
    ? '/api/teacher/roster?classroomUuid=' + encodeURIComponent(rosterClassroomUuid)
    : '/api/teacher/roster');

  renderRosterSource(snapshot);

  const rosters = snapshot && snapshot.rosters ? snapshot.rosters : [];

  // 当前这份名单：服务器上标记为"当前"的那份，没有就用第一份
  const active = rosters.find(r => r.id === snapshot.activeRosterId) || rosters[0];

  if (!active || !active.students || active.students.length === 0) {
    callRoster = null;
    body.classList.add('hidden');
    empty.classList.remove('hidden');

    // 空的原因不止一种。被班主任强制时，那句"去 App 同步一份"是错的建议 ——
    // 这位老师同步上来的名单在这个班里本来就不会被采用，照着做只会白忙一场。
    if (snapshot && snapshot.source === 'headTeacher') {
      empty.textContent = '这个班用的是班主任统一上传的名单，你自己的名单在这个班里不会被采用，' +
        '所以这里没有可呼叫的学生。';
    } else if (!rosterClassroomUuid) {
      empty.textContent = '服务器上还没有你的名单。去 App 的「名单」页导入，再点「同步名单到服务器」。';
    } else {
      empty.textContent = '这个班在服务器上还没有你的名单。先把名单粘贴到上面「名单」那一块并上传。';
    }

    return;
  }

  callRoster = active;
  body.classList.remove('hidden');
  empty.classList.add('hidden');

  const templates = snapshot.templates || [];
  const activeTemplate = templates.find(t => t.id === snapshot.activeTemplateId) || templates[0];

  clearNode(templateSelect);
  if (templates.length === 0) {
    templateSelect.appendChild(make('option', { text: '（服务器上没有模板）', attrs: { value: '' } }));
  } else {
    for (const t of templates) {
      const option = make('option', { text: t.name });
      option.value = t.id;
      option.selected = !!(activeTemplate && t.id === activeTemplate.id);
      templateSelect.appendChild(option);
    }
  }

  clearNode(list);
  for (const s of active.students) {
    const input = make('input', { attrs: { type: 'checkbox', 'data-call-student': s.id } });
    input.checked = !!callSelection[s.id];
    // 与 App 里的名单页显示同一组字段：学号、简写、小组、性别
    const detail = [s.studentNo, s.shortName, s.group, s.gender].filter(Boolean).join('，');
    const children = [input, make('span', { text: s.name })];
    if (detail) children.push(make('span', { className: 'pick-detail', text: '（' + detail + '）' }));
    list.appendChild(make('div', { className: 'pick-row' }, children));
  }

  list.querySelectorAll('input[data-call-student]').forEach(input => {
    input.addEventListener('change', () => {
      callSelection[input.dataset.callStudent] = input.checked;
    });
  });
}

/// 把"这个班现在用谁的名单""我能不能上传"摆出来，并据此决定要不要给上传入口。
///
/// 判定放在服务器（Core 的 ClassroomRosterRules），这里只做展示。两边各判一次的话，
/// 迟早会出现"界面让传、服务器默默丢掉"—— 而老师只会以为自己白录了一遍。
function renderRosterSource(snapshot) {
  const state = document.getElementById('rosterSource');
  const box = document.getElementById('rosterUploadBox');
  const locked = document.getElementById('rosterLocked');
  if (!state || !box || !locked) return;

  const source = (snapshot && snapshot.source) || '';
  const canUpload = !snapshot || snapshot.canUpload !== false;

  // 与服务器 ClassroomRosterRules.Label 同一组说法：界面上叫一个名字、
  // 接口日志里叫另一个名字的话，排查时对不上号。
  state.textContent = '这个班现在用的是：' + (source === 'headTeacher'
    ? '班主任统一上传的名单'
    : (source === 'own' ? '我自己导入的名单' : '还没有名单'));

  box.classList.toggle('hidden', !canUpload);
  locked.classList.toggle('hidden', canUpload);

  if (!canUpload) {
    // 这段话与服务器 ClassroomRosterRules.LockedHint 是同一句
    //（服务器那句会把班级名放进括号里，这里班级就在上面选着，所以不重复）。
    // 各说一套的话，老师会以为是两件事，然后反复试。
    state.textContent += '（班主任设为强制，不能改）';
    locked.textContent = '这个班的名单由班主任统一管理并设为了强制，你不能再上传自己的名单。' +
      '要改用你自己那份，请联系班主任取消强制。';
  }
}

/// 上传我自己这个班的名单。
///
/// 直接贴 CSV，用的就是 App 导入名单那套解析器（表头、空行、引号、从 Excel 粘贴都认），
/// 所以网页上录一份名单与在 App 里录一份，结果是一样的。
async function submitTeacherRoster() {
  setBanner('rosterError', '');
  setBanner('rosterResult', '');

  if (!rosterClassroomUuid) {
    setBanner('rosterError', '还没有可选班级：等管理员把班级授权给你之后再传名单。');
    return;
  }

  const csv = fieldValue('rosterCsv').trim();

  if (!csv) {
    setBanner('rosterError', '请把名单粘贴进来。');
    return;
  }

  const result = await apiJson('/api/teacher/roster', {
    method: 'PUT',
    body: JSON.stringify({ classroomUuid: rosterClassroomUuid, csvText: csv })
  });

  // 被班主任强制时服务器回的是 200 + {ok:false,error}：这里必须照样当失败处理，
  // 否则界面上会显示"已上传"，而这个班的名单其实一点没变。
  if (result && result.ok) {
    const area = document.getElementById('rosterCsv');
    if (area) area.value = '';
    setBanner('rosterResult', '名单已保存到服务器，这个班现在有 ' + result.rosters + ' 份名单。');
  } else {
    setBanner('rosterError', (result && result.error) || '上传失败。');
  }

  await loadTeacherRoster();
}

function setCallSelection(value) {
  document.querySelectorAll('input[data-call-student]').forEach(input => {
    input.checked = value;
    callSelection[input.dataset.callStudent] = value;
  });
}

function selectedCallStudents() {
  return Object.keys(callSelection).filter(id => callSelection[id]);
}

/// 拼一次呼叫。preview 为真时只拼不发（教室里不会有任何动静）。
async function submitTeacherCall(preview) {
  setBanner('callError', '');
  setBanner('callResult', '');

  const students = selectedCallStudents();
  const targets = selectedTeacherTargets();
  const templateId = document.getElementById('callTemplate').value;

  if (students.length === 0) {
    setBanner('callError', '先勾几位学生。');
    return;
  }

  // 推送必须勾班级；预览可以先不勾 —— 服务器会用你的默认科目拼一份给你看
  if (targets.length === 0 && !preview) {
    setBanner('callError', '还没勾班级 —— 在上面「我的班级」里勾一个。');
    return;
  }

  if (!templateId) {
    setBanner('callError', '服务器上还没有呼叫模板：去 App 的「呼叫」页拼一个，再点「同步名单到服务器」。');
    return;
  }

  const display = readDisplayParams();

  const result = await apiJson('/api/teacher/call', {
    method: 'POST',
    body: JSON.stringify({
      targetUuids: targets,
      studentIds: students,
      templateId: templateId,
      previewOnly: !!preview,
      speak: display.speak,
      interrupt: display.interrupt,
      display: display.display,
      fontSize: display.fontSize,
      holdMs: display.holdMs
    })
  });

  if (!result || !result.ok) {
    const detail = result && result.results
      ? result.results.filter(r => !r.ok).map(r => r.classroomName + '：' + r.error).join('；')
      : '';

    setBanner('callError', ((result && result.message) || '呼叫失败。') + (detail ? ' ' + detail : ''));
    return;
  }

  // 拼出来的那几句话原样摆出来：老师要能看见"到底喊了什么"，
  // 而不是只看到一句"已发送"。纯文本走 textContent，不拼 HTML。
  setBannerLines('callResult',
    preview ? '预览（还没有发出去）' : (result.message || '已发送'),
    Array.isArray(result.messages) ? result.messages : []);
}

/* ---------- 教室回复 ----------
 *
 * 教室端能回一句「知道了」、一条快捷回复、一句文字，或者一小段语音。服务器把每条回复
 * 包成一个 kind 为 "reply" 的信封，挂到**这间教室当前绑定的教师**的长轮询上。
 *
 * 关键取舍：这些回复只留在本页面的内存里，不落盘、也不问服务器要历史 ——
 * 因为服务器根本没有历史。回复只投给"当时正好拿着那条长轮询"的那一页，投完就没了。
 * 所以"换台电脑打开就看不见之前收过的回复"是这套设计的直接结果，不是漏做；
 * 真正需要追查"我错过了哪几条"的场合在 App 里解决（它自己能对上 replyToId 并留记录），
 * 这一页不重复造一份。
 *
 * 最多留 30 条：一条语音回复的 WAV 可以到 650 KB，留几百条会把标签页撑爆。
 */

const REPLY_KEEP = 30;

// 同时盯几间教室。每间教室都是一条常驻长轮询：老师勾三五个班是常见用法，
// 而内置管理员看得见全校的班，全勾上就是几十条连接 —— 没有意义，也没有必要。
const REPLY_MAX_WATCH = 12;

// 桌面通知在安全上下文里才存在，这句话在界面与提示里共用
const REPLY_INSECURE_HINT =
  '浏览器的桌面通知需要 HTTPS（或本机 localhost）。当前是 http://，所以这里只能用页面内提示。';

let replyEntries = [];      // 收到的回复，新的在前
let replyUnread = 0;        // 面板不在视野里时累加的未读数
let replyWatchers = {};     // uuid → { uuid, name, token, since, stopped }
let replyWatchErrors = {};  // uuid → 订阅失败的原因（摆给老师看）
let replySync = Promise.resolve();   // syncReplyWatchers 的串行队列，见那里
let replyAudioContext = null;        // 播放语音用的 AudioContext，第一次播放时才建

/// 回复方式的说法，与 Core 里 ReplyKinds.Label 一字不差。
/// 两边各写一套的话，界面上叫一个词、日志里叫另一个词，排查时对不上号。
function replyKindLabel(kind) {
  switch (kind) {
    case 'ack': return '知道了';
    case 'quick': return '快捷回复';
    case 'text': return '文字回复';
    case 'voice': return '语音回复';
    default: return '回复';
  }
}

/// 一条回复的本地时间。
///
/// Id 就是它的发送时刻（yyyyMMddHHmmssfff，格式见 Core 的 MessageIds.cs），
/// 所以这里不必另记时间：一条回复迟到多久都不影响它显示成"几点几分发的"。
/// 认不出来（比如老版本发的随机串）就退回"刚刚" —— 它确实是刚被送上来的。
function replyTimeText(id) {
  const text = String(id == null ? '' : id);
  if (!/^\d{17}$/.test(text)) return '刚刚';

  const at = new Date(
    Number(text.slice(0, 4)), Number(text.slice(4, 6)) - 1, Number(text.slice(6, 8)),
    Number(text.slice(8, 10)), Number(text.slice(10, 12)), Number(text.slice(12, 14)),
    Number(text.slice(14, 17)));

  if (isNaN(at.getTime())) return '刚刚';

  const pad = n => String(n).padStart(2, '0');
  const clock = pad(at.getHours()) + ':' + pad(at.getMinutes()) + ':' + pad(at.getSeconds());
  const now = new Date();

  // 跨天的回复带上日期：只写 23:32:25 的话，昨天那条会被当成今天的
  return at.toDateString() === now.toDateString()
    ? clock
    : pad(at.getMonth() + 1) + '-' + pad(at.getDate()) + ' ' + clock;
}

/// 语音时长。毫秒 → 「3 秒」「3.1 秒」。
function replyDurationText(ms) {
  if (!ms || ms <= 0) return '';
  const seconds = ms / 1000;
  return (seconds >= 10 ? Math.round(seconds) : Math.round(seconds * 10) / 10) + ' 秒';
}

/// 收下一条回复（长轮询分发过来的那一条）。
function addReply(envelope) {
  const from = String(envelope.from || '教室');
  const text = String(envelope.text || '');
  const rawId = String(envelope.id || '');

  // 同一条只收一次：长轮询断线重连时服务器会把最近的历史补发一遍
  //（MessageQueue 留 2048 条），没有 id 的旧信封只好按"谁 + 说了什么 + 服务器时间"退而求其次
  const key = rawId || (from + '|' + text + '|' + String(envelope.at || ''));

  if (replyEntries.some(entry => entry.key === key)) return;

  const entry = {
    key: key,
    id: rawId,
    replyToId: String(envelope.replyToId || ''),
    kind: String(envelope.replyKind || 'text'),
    from: from,
    text: text,
    audioBase64: typeof envelope.replyAudioBase64 === 'string' ? envelope.replyAudioBase64 : '',
    durationMs: Number(envelope.replyAudioDurationMs) || 0
  };

  replyEntries.unshift(entry);

  if (replyEntries.length > REPLY_KEEP) {
    replyEntries.length = REPLY_KEEP;
  }

  // 面板正被看着就不算未读：数字跳一下又立刻归零，只会让人以为自己错过了什么
  if (!replyPanelInView()) {
    replyUnread++;
  }

  renderReplies();
  renderReplyUnread();
  notifyReply(entry);
}

/// 把内存里那几条画出来。新的在上，每行一段。
function renderReplies() {
  const host = document.getElementById('replyList');
  if (!host) return;

  if (replyEntries.length === 0) {
    clearNode(host);
    host.appendChild(make('div', {
      className: 'empty',
      text: '还没有收到回复。勾上「可喊话的班级」里的班级，教室回的话就会出现在这里。'
    }));
    return;
  }

  clearNode(host);
  for (const entry of replyEntries) {
    const label = replyKindLabel(entry.kind);
    const time = replyTimeText(entry.id);
    const duration = replyDurationText(entry.durationMs);

    const children = [
      make('div', { className: 'reply-head' }, [
        make('span', { className: 'reply-from', text: entry.from }),
        make('span', { className: 'chip info', text: label }),
        make('span', { className: 'muted-inline', text: time })
      ]),
      make('div', { className: 'reply-text', text: entry.text })
    ];

    // 语音回复：一个播放按钮加时长。为什么不用 <audio src="data:audio/wav;base64,...">：
    // 本服务器的 CSP 是 default-src 'none' 且没有写 media-src（见 WebUi.cs），
    // 浏览器会把 data: 的音频源直接拦掉，界面上只会留下一个点不动的播放器。
    // 改成在脚本里解码这段 WAV 再播（playReplyAudio），CSP 管不到它。
    if (entry.kind === 'voice') {
      const voiceChildren = [make('button', {
        className: 'tonal small',
        text: '播放语音',
        attrs: { 'data-action': 'reply-play', 'data-reply-id': entry.key }
      })];
      if (duration) voiceChildren.push(make('span', { className: 'muted-inline', text: duration }));
      children.push(make('div', { className: 'reply-extra' }, voiceChildren));
    }

    host.appendChild(make('div', { className: 'reply-row' }, children));
  }
}

/// 未读数。就挂在面板标题后面。
function renderReplyUnread() {
  const el = document.getElementById('replyUnread');
  if (!el) return;

  if (replyUnread <= 0) {
    el.classList.add('hidden');
    el.textContent = '';
    return;
  }

  el.classList.remove('hidden');
  el.textContent = '未读 ' + replyUnread;
}

/// 面板现在是不是在视野里（决定未读要不要加、要不要清零）。
function replyPanelInView() {
  const panel = document.getElementById('replySection');
  if (!panel || typeof panel.getBoundingClientRect !== 'function') return false;

  const rect = panel.getBoundingClientRect();
  const height = (typeof window !== 'undefined' && window.innerHeight) || 0;

  return rect.bottom > 0 && rect.top < height;
}

/// 滚到回复面板就把未读清零。
///
/// 用"它在视野里"来判定"看过了"，比再点一下省事，也不必猜他到底看到哪一条。
function onReplyScroll() {
  if (replyUnread > 0 && replyPanelInView()) {
    markRepliesRead();
  }
}

function markRepliesRead() {
  replyUnread = 0;
  renderReplyUnread();
}

/// 清空。清掉的只是这一页内存里的那几条 —— 服务器那边本来也没有历史可清。
function clearReplies() {
  replyEntries = [];
  replyUnread = 0;
  renderReplies();
  renderReplyUnread();
}

/// 桌面通知的状态与入口。
///
/// 为什么不总是摆一个「开启桌面通知」按钮：Notification API 只在**安全上下文**里存在
///（HTTPS，或 http://localhost）。而这台服务器默认就部署在 http://<内网地址>:8080 上，
/// 这种页面里那个按钮点了不会有任何反应 —— 浏览器连 Notification 这个对象都不给。
/// 与其放一个必然点不动的按钮，不如老老实实说清原因，只留页面内提示。
function renderReplyNotifyState() {
  const button = document.getElementById('replyNotifyBtn');
  const state = document.getElementById('replyNotifyState');
  if (!button || !state) return;

  const secure = typeof window !== 'undefined' && window.isSecureContext === true;
  const supported = secure && typeof Notification !== 'undefined';

  if (!supported) {
    // 安全上下文不满足时连按钮都不给：给出来就是一个骗人的入口
    button.classList.add('hidden');
    state.textContent = REPLY_INSECURE_HINT;
    return;
  }

  button.classList.remove('hidden');

  const permission = Notification.permission;

  button.textContent = permission === 'granted' ? '桌面通知已开启' : '开启桌面通知';
  button.disabled = permission === 'granted' || permission === 'denied';

  state.textContent = permission === 'granted'
    ? '桌面通知：已开启。页面不在前台时，新回复会弹一条系统通知。'
    : (permission === 'denied'
      ? '桌面通知：被浏览器拒绝。要开启请点地址栏左边的图标，把「通知」改回允许。'
      : '桌面通知：未开启。点上面的按钮，浏览器会问你一次。');
}

/// 点「开启桌面通知」：问浏览器要一次权限。
async function enableReplyNotify() {
  const secure = typeof window !== 'undefined' && window.isSecureContext === true;

  if (!secure || typeof Notification === 'undefined') {
    // 按钮本该被藏起来（见 renderReplyNotifyState），走到这里也再确认一次并说明原因
    renderReplyNotifyState();
    toast(REPLY_INSECURE_HINT);
    return;
  }

  try {
    const permission = await Notification.requestPermission();

    if (permission !== 'granted') {
      toast(permission === 'denied' ? '浏览器拒绝了桌面通知。' : '没有开启桌面通知。');
    }
  } catch (e) {
    toast('开启桌面通知失败：' + e.message);
  }

  renderReplyNotifyState();
}

/// 新回复弹一条系统通知。
///
/// 只在页面不在前台时弹：老师就坐在这一页前面的话，回复已经在面板里了，
/// 再叠一条系统通知只会挡住他正在写的东西。切到别的标签页、把窗口最小化之后才值得提醒 ——
/// 那会儿他看不见这一页，也看不见面板上那个未读数。
function notifyReply(entry) {
  const secure = typeof window !== 'undefined' && window.isSecureContext === true;

  if (!secure) return;                                        // 非安全上下文里根本没有这个 API
  if (typeof Notification === 'undefined') return;
  if (Notification.permission !== 'granted') return;          // 没授权就别打扰
  if (document.visibilityState === 'visible') return;         // 页面在前台：面板自己会显示

  try {
    new Notification('「' + entry.from + '」' + replyKindLabel(entry.kind), {
      body: entry.text || '（一段语音回复）',
      tag: 'classshout-reply-' + entry.key
    });
  } catch (e) {
    // 通知失败不该影响面板本身：回复已经进了列表，那才是主要目的
  }
}

/// 播一条语音回复。
///
/// 用 Web Audio 解码这段 WAV 再播，理由见 renderReplies 里那段注释（CSP 拦 data: 音频）。
function playReplyAudio(key) {
  const entry = replyEntries.find(item => item.key === key);
  if (!entry || !entry.audioBase64) {
    toast('这条回复没有语音。');
    return;
  }

  const AudioCtor = typeof window !== 'undefined'
    ? (window.AudioContext || window.webkitAudioContext)
    : null;

  if (!AudioCtor) {
    toast('这个浏览器不支持播放语音。');
    return;
  }

  try {
    const binary = atob(entry.audioBase64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }

    replyAudioContext = replyAudioContext || new AudioCtor();

    // 回调式解码比 Promise 式更老也更稳（Safari 一直是回调式）
    replyAudioContext.decodeAudioData(bytes.buffer, buffer => {
      const source = replyAudioContext.createBufferSource();
      source.buffer = buffer;
      source.connect(replyAudioContext.destination);
      source.start(0);
    }, () => toast('这段语音解不开。'));
  } catch (e) {
    toast('这段语音播不出来：' + e.message);
  }
}

/// 面板上"正在接收哪几个班"那行字。
function renderReplyPanelState() {
  const el = document.getElementById('replyWatching');
  if (!el) return;

  const watching = Object.keys(replyWatchers).map(uuid => replyWatchers[uuid].name);
  const failed = Object.keys(replyWatchErrors).map(uuid =>
    classroomNameOf(uuid) + '（' + replyWatchErrors[uuid] + '）');

  let text = watching.length === 0
    ? '还没有在盯任何班级：在上面「可喊话的班级」里勾上班级，这里就会开始收它们的回复。'
    : '正在接收：' + watching.join('、') + ' 的回复。';

  if (failed.length > 0) {
    text += ' 没能订阅：' + failed.join('、') + '。';
  }

  el.textContent = text;
}

function classroomNameOf(uuid) {
  const record = (teacherClassrooms || []).find(item => item.uuid === uuid);
  return record ? record.name : uuid;
}

/// 进老师视图时先把面板画一遍（内存里可能已经有几条了）。
function initReplyPanel() {
  renderReplies();
  renderReplyUnread();
  renderReplyPanelState();
  renderReplyNotifyState();
}

/// 退出登录时把这页记的东西连同长轮询一起丢掉。
function resetReplyPanel() {
  stopAllReplyWatchers();
  replyEntries = [];
  replyUnread = 0;
  replyWatchErrors = {};
}

/* ---------- 教室回复：长轮询 ----------
 *
 * 服务器没有"按老师订阅"的通道：收回复的长轮询是**按教室**开的
 *（/api/teachers/{token}/events?since=N，token 来自"把这个账号绑到这间教室"）。
 * 所以这一页先给自己绑一次（账号已被管理员授权，不必再输教室口令），
 * 再为每间勾上的教室各开一条长轮询。
 *
 * 只盯勾上的那几间：每间都是一条常驻连接，而且老师要收回复的，
 * 正是他刚刚要喊话的那几个班。
 */

/// 让"正在盯的班级"与勾选对齐。
function syncReplyWatchers() {
  // 串行化：班级列表刷新、勾选变化都会触发它，并发跑会给同一间教室绑两次
  //（多一条要清理的长轮询，也多一条挂在服务器内存里的教师会话）
  replySync = replySync.then(runReplySync, runReplySync);
  return replySync;
}

async function runReplySync() {
  const wanted = selectedTeacherTargets().slice(0, REPLY_MAX_WATCH);

  Object.keys(replyWatchers).forEach(uuid => {
    if (wanted.indexOf(uuid) < 0) stopReplyWatcher(uuid);
  });

  Object.keys(replyWatchErrors).forEach(uuid => {
    if (wanted.indexOf(uuid) < 0) delete replyWatchErrors[uuid];
  });

  for (const uuid of wanted) {
    if (replyWatchers[uuid]) continue;
    await startReplyWatcher(uuid);
  }

  renderReplyPanelState();
}

/// 把账号绑到这间教室，拿到它的教师令牌，再开一条长轮询。
///
/// 绑定走的是"已被授权就不必口令"那条规则（见服务器的 BindTeacher）：
/// 管理员的授权记录本来就摆在那里，网页这边不该再要一遍教室口令。
async function startReplyWatcher(uuid) {
  let bound = null;

  try {
    bound = await apiJson('/api/teachers/bind', {
      method: 'POST',
      body: JSON.stringify({
        uuid: uuid,
        secret: '',
        teacherName: (currentUser && currentUser.displayName) || '网页教师'
      })
    });
  } catch (e) {
    replyWatchErrors[uuid] = '连接服务器失败';
    return;
  }

  if (!bound || !bound.ok || !bound.token) {
    replyWatchErrors[uuid] = (bound && bound.error) || '订阅失败';
    return;
  }

  delete replyWatchErrors[uuid];

  const watcher = {
    uuid: uuid,
    name: classroomNameOf(uuid),
    token: bound.token,

    // 0 = 从此刻开始，不补发历史（服务器就是按这个约定解释 since 的）。
    // 网页这边不要历史：上一次打开时收到的回复不该在这一次又冒出来。
    since: 0,
    stopped: false
  };

  replyWatchers[uuid] = watcher;

  // 不 await：这是一条常驻循环，等它就等于把整个界面卡在这里
  pollReplyEvents(watcher);
}

function stopReplyWatcher(uuid) {
  const watcher = replyWatchers[uuid];
  if (!watcher) return;

  watcher.stopped = true;
  delete replyWatchers[uuid];
}

function stopAllReplyWatchers() {
  Object.keys(replyWatchers).forEach(uuid => stopReplyWatcher(uuid));
  replyWatchers = {};
}

/// 一条教室的长轮询循环。
///
/// 用裸 fetch 而不是上面的 api()：api() 见到 401 会当成"登录过期"把人退回登录页，
/// 而这里的 401 只说明这条**教室绑定**失效了（比如服务器重启过），账号本身还好好的。
async function pollReplyEvents(watcher) {
  try {
    while (!watcher.stopped) {
      let batch = null;

      try {
        const headers = {};
        if (authToken) headers['X-Auth-Token'] = authToken;

        const response = await fetch(
          '/api/teachers/' + encodeURIComponent(watcher.token) + '/events?since=' + watcher.since,
          { headers: headers });

        // 绑定没了就停：下次刷新班级列表或重新勾选会再绑一次
        if (response.status === 401) return;

        if (response.ok) batch = await response.json();
      } catch (e) {
        batch = null;
      }

      if (watcher.stopped) return;

      if (!batch) {
        // 网络断了先退一步再试。不弹提示：教室离线、服务器重启都是常态，
        // 一条转个不停的错误横幅只会把真正要看的回复盖掉。
        await sleep(5000);
        continue;
      }

      if (typeof batch.next === 'number') {
        watcher.since = batch.next;
      }

      (batch.events || []).forEach(dispatchRelayEvent);
    }
  } finally {
    // 这条循环结束了就把登记摘掉（401、页面切走都走这里）。
    // 留一个"早就停了"的条目在 replyWatchers 里，下一次对齐会以为它还在跑、
    // 于是不再重新绑定 —— 界面看起来一切正常，回复却再也不来。
    if (replyWatchers[watcher.uuid] === watcher) {
      delete replyWatchers[watcher.uuid];
      renderReplyPanelState();
    }
  }
}

/// 长轮询送上来的每一条事件都从这里过。
///
/// 只处理 reply：这一页没有教室状态与喊话回显的位置 —— status / classroomOnline /
/// classroomOffline / textShout / audio* / image* / stop 都是给教室端和 App 用的，
/// 网页既没有地方显示它们，也不该因为"多了一种事件"就整条轮询出错。
/// 认不出来的 kind 一律忽略（老服务器、未来的新事件都走这条路）。
function dispatchRelayEvent(envelope) {
  if (!envelope || typeof envelope !== 'object') return;

  if (envelope.kind === 'reply') {
    addReply(envelope);
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/* ---------- 我的班级（班主任） ----------
 *
 * 班主任是"教师"与"管理员"中间的那一级：他能管**自己当班主任的那几间班**的权限
 * （给别的老师授权、收回）与这个班全班统一使用的名单，但管不到别人的班，也管不到账号本身。
 *
 * 服务器那三条边界（只看得见自己的班、只能增删普通任课老师、收回时不碰别人的班主任授权）
 * 都写在接口里，这里只是把它们摆出来 —— 界面藏起来的入口不是授权规则。
 */

// 我当班主任的班级（/api/head-teacher/classrooms 的那份）。
// 它同时是"授权给谁"的姓名解析表，见 resolveTeacherAccount。
let headTeacherClassrooms = [];

/// 班主任那一块：拿得到班就显示，一间都没有就整块藏起来。
///
/// 为什么不给普通老师显示一个空架子：他看到的会是一张只有标题的卡片，
/// 只会以为界面坏了 —— 而"我不是任何班的班主任"本来就是一条正常状态。
/// 内置管理员在服务器那边拿到的是全部教室，所以他永远看得见这一块。
async function loadHeadTeacherSection() {
  const section = document.getElementById('headTeacherSection');
  if (!section) return;

  const data = await apiJson('/api/head-teacher/classrooms');
  headTeacherClassrooms = Array.isArray(data) ? data : [];

  if (headTeacherClassrooms.length === 0) {
    section.classList.add('hidden');
    return;
  }

  section.classList.remove('hidden');
  renderHeadTeacherClassrooms();

  // 每间班的名单状态（传了几名学生、有没有强制）要单独问一次：
  // 列表接口只回"有没有名单"，而"有几名学生"只有那份名单自己知道。
  await Promise.all(headTeacherClassrooms.map(c => loadClassroomRosterState(c.uuid)));
}

function renderHeadTeacherClassrooms() {
  const host = document.getElementById('headTeacherList');
  if (!host) return;

  clearNode(host);
  for (const c of headTeacherClassrooms) {
    // 变量名不能以 on 开头：那会撞上"内联事件属性"的结构性检查（on* =），
    // 而那个检查宁可误报也不能漏报 —— 见 scripts/smoke-webui.mjs
    const statusChip = c.online
      ? make('span', { className: 'chip ok', text: '在线' })
      : make('span', { className: 'chip', text: '离线' });

    // 名单状态那一行由 loadClassroomRosterState 填：先把位置留出来
    const stateId = 'ht-roster-state-' + c.uuid;
    const csvId = 'ht-csv-' + c.uuid;
    const enforceId = 'ht-enforce-' + c.uuid;
    const grantId = 'ht-grant-' + c.uuid;

    const rows = [];
    for (const t of (c.teachers || [])) {
      // 科目与用户名都摆出来：同一所学校里重名的老师很常见，
      // 班主任要收回权限时得先确认这一行是哪一位。
      const detail = [t.username, t.subject].filter(Boolean).join('，');

      const teacherCell = make('td');
      teacherCell.appendChild(document.createTextNode(t.displayName));
      if (t.asHeadTeacher) {
        teacherCell.appendChild(document.createTextNode(' '));
        teacherCell.appendChild(make('span', { className: 'chip info', text: '班主任' }));
      }
      if (detail) {
        teacherCell.appendChild(document.createTextNode(' '));
        teacherCell.appendChild(make('span', { className: 'muted-inline', text: detail }));
      }

      const actionCell = make('td', { className: 'cell-actions-plain' });
      // 班主任那一行没有「收回」：班主任的任免只在管理员手里。
      // 否则一位班主任可以给自己拉一个"班主任同伴"，两人的权限互相兜底。
      if (!t.asHeadTeacher) {
        actionCell.appendChild(make('button', {
          className: 'outlined small',
          text: '收回',
          attrs: {
            'data-action': 'head-teacher-revoke',
            'data-uuid': c.uuid,
            'data-user-id': t.userId,
            'data-user-name': t.displayName,
            'data-classroom-name': c.name
          }
        }));
      }

      rows.push(make('tr', {}, [
        teacherCell,
        make('td', { text: fmtTime(t.grantedAt) }),
        actionCell
      ]));
    }

    const card = make('div', { className: 'ht-card' });
    const title = make('h3');
    title.appendChild(document.createTextNode(c.name + ' '));
    title.appendChild(statusChip);
    card.appendChild(title);
    card.appendChild(make('p', {
      className: 'muted ht-state',
      text: '名单状态读取中…',
      attrs: { id: stateId }
    }));

    // 名单输入框与 App 的「名单」页是同一套格式与同一份解析器（Core 的 RosterCsv），
    // 所以这里的提示也照着它写：只有姓名必填，其余四项留空就行。
    card.appendChild(make('label', {
      text: '上传这个班统一使用的名单（每行一位学生：姓名,学号,简写,小组,性别 —— ' +
        '只有姓名是必填，后面四项留空就行；可以直接从 Excel 里复制粘贴，带表头也没关系）',
      attrs: { for: csvId }
    }));
    card.appendChild(make('textarea', {
      attrs: {
        id: csvId,
        rows: '5',
        spellcheck: 'false',
        placeholder: '姓名,学号,简写,小组,性别\n张三,01,小张,第一组,男'
      }
    }));

    card.appendChild(make('div', { className: 'row-actions mt-20' }, [
      make('button', {
        className: 'tonal small',
        text: '上传名单',
        attrs: { 'data-action': 'head-teacher-roster-save', 'data-uuid': c.uuid }
      })
    ]));

    card.appendChild(make('label', {
      className: 'inline-check',
      attrs: { for: enforceId }
    }, [
      make('input', { attrs: { id: enforceId, type: 'checkbox' } }),
      ' 强制本班使用这份名单'
    ]));
    card.appendChild(make('p', {
      className: 'muted',
      text: '勾上之后这个班的任课老师只能用它，不能再上传自己的。' +
        '不勾时它只是一份默认名单：谁没传自己那份就用它，传了自己的就用自己的。'
    }));

    card.appendChild(make('h4', { text: '已授权的老师' }));
    if (rows.length > 0) {
      card.appendChild(make('table', {}, [
        make('thead', {}, [
          make('tr', {}, [
            make('th', { text: '老师' }),
            make('th', { text: '授权时间' }),
            make('th')
          ])
        ]),
        make('tbody', {}, rows)
      ]));
    } else {
      card.appendChild(make('p', {
        className: 'muted',
        text: '这个班还没有授权给别的老师。在下面填他的账号 Id 或姓名即可。'
      }));
    }

    card.appendChild(make('label', {
      text: '授权给（账号 Id 或姓名）',
      attrs: { for: grantId }
    }));
    card.appendChild(make('div', { className: 'inline-form' }, [
      make('input', {
        attrs: {
          id: grantId,
          type: 'text',
          autocomplete: 'off',
          placeholder: '例如 zhangsan 或 张老师'
        }
      }),
      make('button', {
        className: 'tonal small',
        text: '授权',
        attrs: {
          'data-action': 'head-teacher-grant',
          'data-uuid': c.uuid,
          'data-name': c.name
        }
      })
    ]));

    host.appendChild(card);
  }

  // 强制开关：勾上/取消都立刻生效（服务器那边就是这个开关本身）。
  // 这里用 change 而不是 data-action：复选框的默认动作是"切换自己"，
  // 走点击分发会被 preventDefault 吃掉，勾了又弹回去。
  headTeacherClassrooms.forEach(c => {
    const box = document.getElementById('ht-enforce-' + c.uuid);
    if (box) box.addEventListener('change', () => setClassroomEnforced(c.uuid, box.checked));
  });
}

/// 问一次这个班的统一名单：几名、什么时候改的、是不是强制。
async function loadClassroomRosterState(uuid) {
  const el = document.getElementById('ht-roster-state-' + uuid);
  if (!el) return;

  const snapshot = await apiJson('/api/teacher/classroom-roster?classroomUuid=' + encodeURIComponent(uuid));

  // 不是自己当班主任的班会回 403 + {error}（接口自己去查，不靠界面藏入口）
  if (!snapshot || snapshot.error) {
    el.textContent = (snapshot && snapshot.error) || '名单状态读取失败。';
    return;
  }

  // 顺便拿服务器那份校准开关：界面上的勾是上一次渲染时的状态，服务器才是真的
  const box = document.getElementById('ht-enforce-' + uuid);
  if (box) box.checked = !!snapshot.enforced;

  el.textContent = describeClassroomRoster(snapshot);
}

/// 「已上传 42 名学生」这类状态行。上传成功后的提示也用它，两处说法保持一致。
function describeClassroomRoster(snapshot) {
  // 与服务器回的那个 students 一样是所有名单的总数：一个班可能留了好几份备用名单
  const count = (snapshot.rosters || [])
    .reduce((sum, r) => sum + ((r.students || []).length), 0);

  if (count === 0) {
    return '还没有上传名单：这个班的任课老师现在各用各的。';
  }

  return '已上传 ' + count + ' 名学生' +
    (snapshot.updatedAt ? '（最后改于 ' + fmtTime(snapshot.updatedAt) + '）' : '') +
    (snapshot.updatedByName ? '，由 ' + snapshot.updatedByName + ' 上传' : '') +
    (snapshot.enforced ? ' · 已强制' : ' · 未强制：任课老师可以传自己的那一份');
}

/// 上传 / 更新这个班的统一名单。
///
/// 顺带把"强制"一起带上：先传名单、再锁住是最常见的用法，分两步的话，
/// 中间那段时间里任课老师传上来的名单会盖过它，而他并不知道马上就不算数了。
async function submitHeadTeacherRoster(uuid) {
  setBanner('headError', '');
  setBanner('headResult', '');

  const area = document.getElementById('ht-csv-' + uuid);
  const csv = area ? area.value.trim() : '';
  const box = document.getElementById('ht-enforce-' + uuid);

  if (!csv) {
    setBanner('headError', '请先把名单粘贴进来。');
    return;
  }

  const result = await apiJson('/api/teacher/classroom-roster', {
    method: 'PUT',
    body: JSON.stringify({
      classroomUuid: uuid,
      csvText: csv,
      enforced: !!(box && box.checked)
    })
  });

  if (result && result.ok) {
    if (area) area.value = '';
    setBanner('headResult', '已上传：这个班现在有 ' + result.students + ' 名学生' +
      (result.enforced ? '，并且已设为强制。' : '。'));
    await loadHeadTeacherSection();
  } else {
    setBanner('headError', (result && result.error) || '上传失败。');
  }
}

/// 切换"强制"。
///
/// 为什么要有这个开关：一个班按哪份名单叫人，必须只有一个答案 ——
/// 一边是班主任传的全班名单、一边是任课老师自己那份，两边都能用的话，
/// 同一个班里两位老师叫出来的人不一样，而谁都以为自己是对的。
async function setClassroomEnforced(uuid, enforced) {
  setBanner('headError', '');
  setBanner('headResult', '');

  const result = await apiJson('/api/teacher/classroom-roster', {
    method: 'PUT',
    body: JSON.stringify({ classroomUuid: uuid, enforced: enforced })
  });

  if (result && result.ok) {
    toast(enforced ? '已设为强制：这个班的任课老师只能用这份名单。' : '已取消强制。');
    await loadHeadTeacherSection();
    return;
  }

  // 还没有名单时不许强制（服务器会拒）。这时把勾退回去 ——
  // 界面上留一个假的勾，下一次刷新又会弹回来，比直接说清更不能接受。
  const box = document.getElementById('ht-enforce-' + uuid);
  if (box) box.checked = !enforced;

  setBanner('headError', (result && result.error) || '设置失败。');
}

/// 给这个班授权一位老师。
///
/// "授权给谁"刻意做成一个填「账号 Id 或姓名」的输入框，而不是下拉：
/// 控制台那份账号列表只对管理员开放，班主任这边**没有**一个能列全校账号的接口 ——
/// 拿不到名单就不该假装有一个下拉。能查的只有"我管的这几个班里已经授权过的老师"，
/// 所以姓名只在这批人里认；认不出来的就明说去问管理员要账号 Id，而不是让人对着一个
/// 填不动的框猜。这也符合边界：班主任能加的是普通任课老师。
async function grantHeadTeacherTeacher(uuid, classroomName) {
  setBanner('headError', '');
  setBanner('headResult', '');

  const input = document.getElementById('ht-grant-' + uuid);
  const text = input ? input.value.trim() : '';

  if (!text) {
    setBanner('headError', '先填要授权的老师的账号 Id 或姓名。');
    return;
  }

  const resolved = resolveTeacherAccount(text);

  if (!resolved.ok) {
    setBanner('headError', resolved.error);
    return;
  }

  const result = await apiJson('/api/head-teacher/bindings', {
    method: 'POST',
    body: JSON.stringify({ classroomUuid: uuid, userId: resolved.userId })
  });

  if (result && result.ok) {
    if (input) input.value = '';
    toast(result.message || ('已把「' + classroomName + '」授权给该老师。'));
    await loadHeadTeacherSection();
  } else {
    setBanner('headError', (result && result.error) || '授权失败。');
  }
}

/// 把老师填的「账号 Id 或姓名」认成一个账号。
///
/// 顺序是：账号 Id → 用户名 → 姓名。前两个本来就是唯一的；姓名可能重名，
/// 重名时宁可让他去问账号 Id，也不要随手挑一个 —— 授错人的后果是"另一位老师
/// 忽然能对别人的班喊话"，而且不会有人发现。
function resolveTeacherAccount(text) {
  const wanted = (text || '').trim();

  if (wanted.length === 0) {
    return { ok: false, error: '先填要授权的老师的账号 Id 或姓名。' };
  }

  // 认识的人 = 我管的这几个班里已经出现过的老师（同一个账号只留一条）
  const known = [];
  (headTeacherClassrooms || []).forEach(c => (c.teachers || []).forEach(t => {
    if (!known.some(k => k.userId === t.userId)) known.push(t);
  }));

  const lower = wanted.toLowerCase();

  const byId = known.find(t => (t.userId || '').toLowerCase() === lower);
  if (byId) return { ok: true, userId: byId.userId };

  const byUsername = known.filter(t => (t.username || '').toLowerCase() === lower);
  if (byUsername.length === 1) return { ok: true, userId: byUsername[0].userId };

  const byName = known.filter(t => (t.displayName || '') === wanted);
  if (byName.length === 1) return { ok: true, userId: byName[0].userId };

  if (byName.length > 1) {
    return {
      ok: false,
      error: '有 ' + byName.length + ' 位老师都叫「' + wanted + '」，认不出是哪一位：' +
             '请填账号 Id（可以问管理员）。'
    };
  }

  return {
    ok: false,
    error: '认不出「' + wanted + '」是哪位老师。这里只能按姓名认出「我的班级」里已经出现过的老师；' +
           '别的人请让管理员在控制台的「用户」页把他的账号 Id 发给你，直接填那个 Id 也行。'
  };
}

/// 收回某位普通任课老师在这个班的权限。
async function revokeHeadTeacherBinding(uuid, userId, userName, classroomName) {
  if (!confirm('收回「' + userName + '」在「' + classroomName + '」的权限吗？\n\n' +
               '收回后这位老师不能再绑定这个班，也不能再对它喊话与呼叫。\n\n' +
               '（班主任的任免只有管理员能做，这里只能收回普通任课老师。）')) return;

  const result = await apiJson('/api/head-teacher/bindings?classroomUuid=' + encodeURIComponent(uuid) +
                               '&userId=' + encodeURIComponent(userId), { method: 'DELETE' });

  if (result && result.ok) {
    toast('已收回。');
    await loadHeadTeacherSection();
  } else {
    // 越界的请求（比如想收回另一位班主任）由服务器拒绝，把它那句话原样显示出来
    setBanner('headError', (result && result.error) || '收回失败。');
  }
}

/* ---------- 标签页 ---------- */

function showTab(name) {
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === name));
  ['overview', 'classrooms', 'users', 'bindings', 'settings', 'update', 'help'].forEach(t => {
    document.getElementById('tab-' + t).classList.toggle('hidden', t !== name);
  });
}

/* ---------- 概览 ---------- */

async function loadTelemetrySetting() {
  const box = document.getElementById('sentryTelemetry');
  if (!box) return;

  const status = document.getElementById('sentryTelemetryStatus');
  try {
    const data = await apiJson('/api/console/telemetry');
    box.checked = !!(data && data.enabled);
    if (status) status.textContent = box.checked ? '当前已启用' : '当前已关闭';
  } catch (e) {
    if (status) status.textContent = '读取遥测设置失败：' + e.message;
  }
}

async function saveTelemetrySetting(enabled) {
  const box = document.getElementById('sentryTelemetry');
  const status = document.getElementById('sentryTelemetryStatus');

  try {
    const result = await apiJson('/api/console/telemetry', {
      method: 'POST',
      body: JSON.stringify({ enabled })
    });
    if (!result || !result.ok) {
      throw new Error((result && result.error) || '保存失败。');
    }

    if (box) box.checked = !!result.enabled;
    if (status) status.textContent = result.enabled ? '当前已启用' : '当前已关闭';
    toast(result.enabled ? '已启用 Sentry 遥测。' : '已关闭 Sentry 遥测。');
  } catch (e) {
    if (box) box.checked = !enabled;
    if (status) status.textContent = '修改失败：' + e.message;
    toast('修改遥测设置失败。');
  }
}

/* ---------- 更新 ---------- */

function setServerUpdateBusy(busy) {
  for (const id of ['checkServerUpdate', 'applyServerUpdate', 'openServerUpdatePage']) {
    const button = document.getElementById(id);
    if (button) button.disabled = busy;
  }
}

async function checkServerUpdate() {
  const status = document.getElementById('updateStatus');
  const result = document.getElementById('updateResult');
  const latest = document.getElementById('updateLatest');
  const notes = document.getElementById('updateNotes');
  const apply = document.getElementById('applyServerUpdate');
  const openPage = document.getElementById('openServerUpdatePage');
  const mirror = document.getElementById('updateMirror');

  if (status) status.textContent = '正在检查更新…';
  if (result) result.classList.add('hidden');
  if (apply) apply.classList.add('hidden');
  if (openPage) openPage.classList.add('hidden');
  if (mirror) mirror.textContent = '';
  serverUpdatePageUrl = '';
  setServerUpdateBusy(true);

  try {
    const data = await apiJson('/api/console/update/check', { method: 'POST' });
    if (!data) throw new Error('服务器没有返回检查结果。');

    if (data.currentVersion) {
      const current = document.getElementById('updateCurrentVersion');
      if (current) current.textContent = data.currentVersion;
    }
    if (data.runtime) {
      const runtime = document.getElementById('updateRuntime');
      if (runtime) runtime.textContent = '（' + data.runtime + '）';
    }

    if (!data.ok) {
      if (status) status.textContent = data.error || '检查更新失败。';
      return;
    }

    if (!data.hasUpdate) {
      if (status) status.textContent = '当前已是最新版本。';
      return;
    }

    if (status) status.textContent = '发现新版本 v' + data.latestVersion + '（当前 v' + data.currentVersion + '）。';
    if (latest) latest.textContent = '最新版本 v' + data.latestVersion;
    if (notes) {
      notes.textContent = data.notes || '';
      notes.classList.toggle('hidden', !data.notes);
    }
    if (result) result.classList.remove('hidden');
    if (mirror) mirror.textContent = data.mirrorLabel ? '本次检查使用的镜像：' + data.mirrorLabel : '';

    if (typeof data.pageUrl === 'string' && /^https?:\/\//i.test(data.pageUrl)) {
      serverUpdatePageUrl = data.pageUrl;
      if (openPage) openPage.classList.remove('hidden');
    }

    if (data.canApply) {
      if (apply) apply.classList.remove('hidden');
    } else if (data.applyHint && status) {
      status.textContent += ' ' + data.applyHint;
    }
  } catch (e) {
    if (status) status.textContent = '检查更新失败：' + e.message;
  } finally {
    setServerUpdateBusy(false);
  }
}

async function applyServerUpdate() {
  const status = document.getElementById('updateStatus');
  const apply = document.getElementById('applyServerUpdate');
  const check = document.getElementById('checkServerUpdate');

  if (!window.confirm('下载并应用更新？服务器会重启，所有已登录会话需要重新登录。')) {
    return;
  }

  if (status) status.textContent = '正在下载并校验更新包，可能需要几分钟…';
  if (apply) apply.classList.add('hidden');
  setServerUpdateBusy(true);

  try {
    const data = await apiJson('/api/console/update/apply', { method: 'POST' });
    if (!data || !data.ok) {
      throw new Error((data && data.error) || '更新失败。');
    }

    if (status) status.textContent = data.message || '更新程序已启动，服务器即将重启。';
    if (check) check.classList.add('hidden');
    setTimeout(() => {
      if (status) status.textContent = '服务器正在重启；请稍后刷新页面并重新登录。';
    }, 2000);
  } catch (e) {
    if (status) {
      status.textContent = '更新请求未完成：' + e.message + '。服务器可能正在重启，请稍后刷新确认版本。';
    }
    setServerUpdateBusy(false);
  }
}

async function loadOverview() {
  const data = await apiJson('/api/console/overview');
  const stats = [
    { num: data.classrooms, label: '已注册教室' },
    { num: data.users, label: '用户账号' },
    { num: data.onlineTeachers, label: '当前在线教师端' },
    { num: data.bindings, label: '班级授权' }
  ];
  const statsHost = document.getElementById('stats');
  clearNode(statsHost);
  for (const s of stats) {
    statsHost.appendChild(make('div', { className: 'stat' }, [
      make('div', { className: 'num', text: s.num }),
      make('div', { className: 'label', text: s.label })
    ]));
  }

  if (data.adminPasswordIsInitial) {
    setBanner('consoleBanner',
      '管理员仍在使用首次启动时自动生成的口令，建议在「用户」页里尽快修改。', 'warn');
  } else {
    setBanner('consoleBanner', '');
  }

  // 一律用 textContent：这里没有任何需要标记的内容，
  // 不给未来的改动留下把服务器返回值当 HTML 解析的机会。
  const meta = document.getElementById('serverMeta');
  if (meta) {
    meta.textContent = '服务器版本 ' + (data.version || '未知') +
                       ' · 服务器时间 ' + fmtTime(data.serverTime);
  }
  const updateCurrent = document.getElementById('updateCurrentVersion');
  if (updateCurrent) updateCurrent.textContent = data.version || '未知';
}

/* ---------- 教室 ---------- */

function fmtTime(value) {
  if (!value) return '—';
  const d = new Date(value);
  const pad = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
         ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

async function loadClassrooms() {
  const list = await apiJson('/api/console/classrooms');
  const host = document.getElementById('classroomList');

  if (!list || list.length === 0) {
    clearNode(host);
    host.appendChild(make('div', { className: 'empty', text: '还没有教室连接过本服务器。' }));
    return;
  }

  const table = make('table', {}, [
    make('thead', {}, [
      make('tr', {}, [
        make('th'),
        make('th', { text: '教室名' }),
        make('th', { text: 'UUID' }),
        make('th', { text: '在线教师' }),
        make('th', { text: '注册时间' }),
        make('th', { text: '最后在线' }),
        make('th')
      ])
    ])
  ]);
  const tbody = make('tbody');
  for (const c of list) {
    // 变量名不能以 on 开头：那会撞上"内联事件属性"的结构性检查（on* =）。
    const teacherStatusCell = make('td');
    if (c.onlineTeachers > 0) {
      teacherStatusCell.appendChild(make('span', {
        className: 'chip ok',
        text: '在线 ' + c.onlineTeachers + ' 人'
      }));
    } else {
      teacherStatusCell.appendChild(make('span', { className: 'chip', text: '无人在线' }));
    }
    if (c.boundTeachers > c.onlineTeachers) {
      teacherStatusCell.appendChild(document.createTextNode(' '));
      teacherStatusCell.appendChild(make('span', {
        className: 'muted-inline',
        text: '绑定 ' + c.boundTeachers
      }));
    }

    const actionCell = make('td', { className: 'cell-actions' }, [
      make('button', {
        className: 'tonal small',
        text: '喊话',
        attrs: { 'data-action': 'shout', 'data-uuid': c.uuid, 'data-name': c.name }
      }),
      make('button', {
        className: 'tonal small',
        text: '授权给老师',
        attrs: { 'data-action': 'grant', 'data-uuid': c.uuid, 'data-name': c.name }
      }),
      make('button', {
        className: 'danger small',
        text: '删除',
        attrs: { 'data-action': 'delete-classroom', 'data-uuid': c.uuid, 'data-name': c.name }
      })
    ]);

    tbody.appendChild(make('tr', {}, [
      make('td', {}, [
        make('input', {
          className: 'share-pick',
          attrs: { type: 'checkbox', value: c.uuid }
        })
      ]),
      make('td', { text: c.name }),
      make('td', { className: 'mono', text: c.uuid }),
      teacherStatusCell,
      make('td', { text: fmtTime(c.registeredAt) }),
      make('td', { text: fmtTime(c.lastSeenAt) }),
      actionCell
    ]));
  }
  table.appendChild(tbody);
  clearNode(host);
  host.appendChild(table);
}

async function deleteClassroom(uuid, name) {
  if (!confirm('确定删除教室「' + name + '」的注册记录吗？\n\n删除后该教室需要在教室端重新连接服务器完成注册，' +
               '已绑定的教师端也会立即失效。\n\n老师忘记口令时正是用这个办法重置。')) return;

  const result = await apiJson('/api/console/classrooms/' + encodeURIComponent(uuid), { method: 'DELETE' });
  toast(result && result.ok ? '已删除。' : '删除失败。');
  await Promise.all([loadClassrooms(), loadOverview()]);
}

/* ---------- 用户 ---------- */

let cachedUsers = [];
let cachedBindings = [];

async function loadUsers() {
  const list = await apiJson('/api/console/users');
  cachedUsers = list || [];
  const host = document.getElementById('userList');

  if (!list || list.length === 0) {
    clearNode(host);
    host.appendChild(make('div', { className: 'empty', text: '还没有老师注册账号。' }));
    return;
  }

  const table = make('table', {}, [
    make('thead', {}, [
      make('tr', {}, [
        make('th', { text: '姓名' }),
        make('th', { text: '任教科目' }),
        make('th', { text: '角色' }),
        make('th', { text: '用户名' }),
        make('th', { text: '邮箱' }),
        make('th', { text: '状态' }),
        make('th', { text: '注册时间' }),
        make('th', { text: '最后登录' }),
        make('th')
      ])
    ])
  ]);
  const tbody = make('tbody');
  for (const u of list) {
      const status = u.disabled
        ? make('span', { className: 'chip bad', text: '已停用' })
        : make('span', { className: 'chip ok', text: '正常' });

      // 内置管理员没有"停用"这个动作：它不是用户库里的一条记录，
      // 停掉等于把自己锁在控制台外面，所以那个按钮对它干脆不出现。
      const rowActions = [
        make('button', {
          className: 'tonal small',
          text: '重置口令',
          attrs: { 'data-action': 'reset', 'data-id': u.id, 'data-name': u.displayName }
        })
      ];
      if (!u.isAdmin) {
        rowActions.push(make('button', {
          className: 'outlined small',
          text: u.disabled ? '启用' : '停用',
          attrs: {
            'data-action': 'toggle-disabled',
            'data-id': u.id,
            'data-disabled': String(!u.disabled)
          }
        }));
      }

      // 科目是教师端注册时填的，喊话来源会显示成"数学张老师"。
      // 控制台上单列一列，是因为同一所学校里重名的老师很常见，
      // 光看姓名分不清哪个账号该授权哪间教室。
      // 「改科目」这个动作也是为它准备的：注册时留空之后，别处就没地方补了；
      // 同一位老师在不同班教不同科目，也在那个对话框里按班级填。
      const subjectCell = make('td');
      const hasPerClassroomSubject = u.subjectByClassroom && Object.keys(u.subjectByClassroom).length > 0;
      if (u.subject) {
        subjectCell.appendChild(document.createTextNode(u.subject));
        if (hasPerClassroomSubject) {
          subjectCell.appendChild(document.createTextNode(' '));
          subjectCell.appendChild(make('span', {
            className: 'muted-inline',
            text: '另 ' + Object.keys(u.subjectByClassroom).length + ' 个班不同'
          }));
        }
      } else if (hasPerClassroomSubject) {
        subjectCell.appendChild(make('span', { className: 'muted-inline', text: '按班级指定' }));
      } else {
        subjectCell.appendChild(document.createTextNode('—'));
      }

      const subjectAction = u.isAdmin ? null : make('button', {
        className: 'outlined small',
        text: '改科目',
        attrs: { 'data-action': 'subject', 'data-id': u.id, 'data-name': u.displayName }
      });

      // 角色只决定"有没有资格当班主任"，具体管哪几个班记在班级授权上
      //（见「班级授权」页，或授权时勾的那个「设为该班的班主任」）。
      // 所以这里升成班主任之后，这一页看不出他管哪个班 —— 那件事在班级那一行上。
      const isHeadTeacher = u.role === 'headTeacher';

      // 内置管理员一律显示"管理员"：它在服务器那边报上来的角色是"班主任"
      //（管理员之上没有更高的角色了），照搬会让人以为它只是个班主任。
      const roleCell = make('td');
      if (u.isAdmin) {
        roleCell.appendChild(make('span', { className: 'chip info', text: '管理员' }));
      } else if (isHeadTeacher) {
        roleCell.appendChild(make('span', { className: 'chip', text: '班主任' }));
      } else {
        roleCell.appendChild(document.createTextNode('教师'));
      }

      // 一个按钮来回切，而不是下拉：取值只有两个，下拉要先展开再选，反而多一步
      const roleAction = u.isAdmin ? null : make('button', {
        className: 'outlined small',
        text: isHeadTeacher ? '改为教师' : '设为班主任',
        attrs: {
          'data-action': 'user-role',
          'data-id': u.id,
          'data-name': u.displayName,
          'data-role': isHeadTeacher ? 'teacher' : 'headTeacher'
        }
      });

      const nameCell = make('td');
      nameCell.appendChild(document.createTextNode(u.displayName));
      if (u.isAdmin) {
        nameCell.appendChild(document.createTextNode(' '));
        nameCell.appendChild(make('span', { className: 'chip info', text: '内置管理员' }));
      }

      const actionCell = make('td', { className: 'cell-actions' });
      for (const action of [...rowActions, subjectAction, roleAction]) {
        if (action) actionCell.appendChild(action);
      }

      tbody.appendChild(make('tr', {}, [
        nameCell,
        subjectCell,
        roleCell,
        make('td', { className: 'mono', text: u.username || '—' }),
        make('td', { className: 'mono', text: u.email || '—' }),
        make('td', {}, [status]),
        make('td', { text: u.isAdmin ? '—' : fmtTime(u.createdAt) }),
        make('td', { text: fmtTime(u.lastLoginAt) }),
        actionCell
      ]));
  }
  table.appendChild(tbody);
  clearNode(host);
  host.appendChild(table);
}

async function toggleDisabled(id, disabled) {
  const result = await apiJson('/api/console/users/' + encodeURIComponent(id) + '/disabled', {
    method: 'POST',
    body: JSON.stringify({ value: disabled })
  });
  toast(result && result.ok ? '已更新。' : '操作失败。');
  await loadUsers();
  await loadBindings();
}

/// 改一位老师的角色（教师 ↔ 班主任）。
///
/// 这里改的只是"有没有资格当班主任"这一层，**具体管哪几个班**是在班级授权上打标记的
/// （见「班级授权」页，以及授权时那个「设为该班的班主任」）。两者同时成立才算数 ——
/// 所以改完角色要刷新列表，让这一页显示的角色与班级那一页上的标记能对上。
async function setUserRole(id, name, role) {
  const result = await apiJson('/api/console/users/' + encodeURIComponent(id) + '/role', {
    method: 'POST',
    body: JSON.stringify({ role: role })
  });

  if (result && result.ok) {
    // 服务器回的是 {ok, role, label}：用它的 label，别在这里自己拼一个中文名，
    // 否则"教师/班主任"这套叫法就有了两个出处。
    toast('已把「' + name + '」的角色改成「' + (result.label || '教师') + '」。');
  } else {
    toast((result && result.error) || '改角色失败。');
  }

  await loadUsers();
}

/* ---------- 班级授权 ---------- */

async function loadBindings() {
  const list = await apiJson('/api/console/bindings');
  cachedBindings = list || [];
  const host = document.getElementById('bindingList');

  if (!list || list.length === 0) {
    clearNode(host);
    host.appendChild(make('div', {
      className: 'empty',
      text: '还没有授权记录。到「教室」页点「授权给老师」即可指派。' +
        '（内置管理员默认对所有班级可用，不需要授权。）'
    }));
    return;
  }

  const table = make('table', {}, [
    make('thead', {}, [
      make('tr', {}, [
        make('th', { text: '老师' }),
        make('th', { text: '班级' }),
        make('th', { text: '授权人' }),
        make('th', { text: '授权时间' }),
        make('th')
      ])
    ])
  ]);
  const tbody = make('tbody');
  for (const b of list) {
    // 班主任那一条带徽标：它会多给这位老师两项能力（管这个班的权限、
    // 传这个班全班统一使用的名单），列表里看不出来的话就成了一条隐形的权限
    const teacherCell = make('td');
    teacherCell.appendChild(document.createTextNode(b.userDisplayName));
    if (b.asHeadTeacher) {
      teacherCell.appendChild(document.createTextNode(' '));
      teacherCell.appendChild(make('span', { className: 'chip info', text: '班主任' }));
    }
    tbody.appendChild(make('tr', {}, [
      teacherCell,
      make('td', { text: b.classroomName }),
      make('td', { text: b.grantedBy }),
      make('td', { text: fmtTime(b.grantedAt) }),
      make('td', { className: 'cell-actions-plain' }, [
        make('button', {
          className: 'outlined small',
          text: '取消授权',
          attrs: {
            'data-action': 'revoke',
            'data-user-id': b.userId,
            'data-uuid': b.uuid,
            'data-user-name': b.userDisplayName,
            'data-classroom-name': b.classroomName
          }
        })
      ])
    ]));
  }
  table.appendChild(tbody);
  clearNode(host);
  host.appendChild(table);
}

let grantTarget = null;

function openGrant(uuid, name) {
  grantTarget = { uuid: uuid, name: name };
  document.getElementById('grantName').textContent = name;
  setBanner('grantError', '');

  const select = document.getElementById('grantUser');

  // 管理员默认就对所有班级可用，把它列进"授权给谁"只会误导人
  const candidates = (cachedUsers || []).filter(u => !u.isAdmin);

  clearNode(select);
  if (candidates.length === 0) {
    select.appendChild(make('option', { text: '（还没有老师注册账号）', attrs: { value: '' } }));
  } else {
    for (const u of candidates) {
      const option = make('option', {
        text: u.displayName +
      // 带上科目：同一所学校里重名的老师很常见，只列姓名容易授错人
          (u.subject ? '（' + u.subject + '）' : '') +
          (u.disabled ? '（已停用）' : '')
      });
      option.value = u.id;
      select.appendChild(option);
    }
  }

  // 「设为该班的班主任」每次打开都清掉：上一次给别人勾的那个勾留在这里，
  // 下一位老师就会被顺手提成班主任 —— 而这是那种不会有人立刻发现的多余权限。
  const asHeadTeacher = document.getElementById('grantAsHeadTeacher');
  if (asHeadTeacher) asHeadTeacher.checked = false;

  document.getElementById('grantOverlay').classList.remove('hidden');
}

function closeGrant() {
  grantTarget = null;
  document.getElementById('grantOverlay').classList.add('hidden');
}

async function submitGrant() {
  const userId = document.getElementById('grantUser').value;
  if (!userId) {
    setBanner('grantError', '请先选择一位老师。');
    return;
  }

  // 勾了"班主任"就一起发上去：服务器那边会顺手把这位老师的账号角色也升成班主任，
  // 免得出现"勾了班主任却什么也管不了"—— 勾是打着的，只有他知道自己还差一步。
  const asHeadTeacher = document.getElementById('grantAsHeadTeacher');

  const result = await apiJson('/api/console/bindings', {
    method: 'POST',
    body: JSON.stringify({
      userId: userId,
      uuid: grantTarget.uuid,
      asHeadTeacher: !!(asHeadTeacher && asHeadTeacher.checked)
    })
  });

  if (result && result.ok) {
    closeGrant();
    toast(result.message || '已授权。');
    await Promise.all([loadBindings(), loadClassrooms(), loadUsers()]);
  } else {
    setBanner('grantError', (result && result.error) || '授权失败。');
  }
}

async function revokeBinding(userId, uuid, userName, classroomName) {
  if (!confirm('取消「' + userName + '」对「' + classroomName + '」的授权吗？\n\n' +
               '该老师将无法再一键绑定这个班级，已经建立的连接也会立即断开。')) return;

  const result = await apiJson('/api/console/bindings?userId=' + encodeURIComponent(userId) +
                               '&uuid=' + encodeURIComponent(uuid), { method: 'DELETE' });
  toast(result && result.ok ? '已取消授权。' : '取消失败。');
  await Promise.all([loadBindings(), loadClassrooms()]);
}

/* ---------- 弹层工具 ---------- */

function showOverlay(id) {
  const el = document.getElementById(id);
  if (el) el.classList.remove('hidden');
}

function hideOverlay(id) {
  const el = document.getElementById(id);
  if (el) el.classList.add('hidden');
}

function fieldValue(id) {
  const el = document.getElementById(id);
  return el ? el.value : '';
}

/* ---------- 添加账号 ---------- */

function openCreateUser() {
  ['newUsername', 'newEmail', 'newDisplayName', 'newSubject', 'newUserPassword'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.value = '';
  });

  setBanner('createUserError', '');
  showOverlay('createUserOverlay');

  const first = document.getElementById('newUsername');
  if (first) first.focus();
}

async function submitCreateUser() {
  const username = fieldValue('newUsername').trim();
  const email = fieldValue('newEmail').trim();
  const displayName = fieldValue('newDisplayName').trim();
  const subject = fieldValue('newSubject').trim();
  const password = fieldValue('newUserPassword');

  if (!username && !email) {
    setBanner('createUserError', '用户名与邮箱至少填一个。');
    return;
  }

  if (password.length < 6) {
    setBanner('createUserError', '初始口令至少 6 位。');
    return;
  }

  const result = await apiJson('/api/console/users', {
    method: 'POST',
    body: JSON.stringify({
      username: username || null,
      email: email || null,
      displayName: displayName || null,
      subject: subject || null,
      password: password
    })
  });

  if (result && result.ok) {
    hideOverlay('createUserOverlay');
    toast(result.message || '账号已创建。');
    await loadUsers();
  } else {
    setBanner('createUserError', (result && result.error) || '创建失败。');
  }
}

/* ---------- 批量导入 ---------- */

function openImportUsers() {
  setBanner('importError', '');
  showOverlay('importOverlay');

  const area = document.getElementById('importCsv');
  if (area) area.focus();
}

async function submitImportUsers() {
  const csv = fieldValue('importCsv');

  if (!csv.trim()) {
    setBanner('importError', '请把要导入的内容粘贴进来。');
    return;
  }

  const result = await apiJson('/api/console/users/import', {
    method: 'POST',
    body: JSON.stringify({ csv: csv })
  });

  if (!result) {
    setBanner('importError', '导入失败。');
    return;
  }

  await loadUsers();

  if (result.failed === 0) {
    hideOverlay('importOverlay');
    toast(`导入完成：成功 ${result.created} 条。`);
    return;
  }

  // 有失败行时不关对话框：把逐行说明留在眼前，管理员改完可以接着再导一次。
  // 失败原因里带着行号，比"3 条失败"有用得多。
  const failedLines = (result.details || []).filter(line => line.indexOf('已创建') < 0);
  setBanner('importError',
    `成功 ${result.created} 条，失败 ${result.failed} 条：\n` + failedLines.join('\n'), 'warn');
}

/* ---------- 喊话 ---------- */

let shoutTarget = null;

function openShout(uuid, name) {
  shoutTarget = { uuid: uuid, name: name };

  const label = document.getElementById('shoutClassroom');
  if (label) label.textContent = name;

  const input = document.getElementById('shoutText');
  if (input) input.value = '';

  setBanner('shoutError', '');
  showOverlay('shoutOverlay');
  if (input) input.focus();
}

async function submitShout() {
  const text = fieldValue('shoutText').trim();

  if (!text) {
    setBanner('shoutError', '请填写要朗读的内容。');
    return;
  }

  const result = await apiJson('/api/console/shout', {
    method: 'POST',
    body: JSON.stringify({ uuid: shoutTarget.uuid, text: text })
  });

  if (result && result.ok) {
    hideOverlay('shoutOverlay');
    toast(result.message || '已发送。');
  } else {
    setBanner('shoutError', (result && result.error) || '发送失败。');
  }
}

/* ---------- 分享班级连接 ---------- */

async function shareClassrooms() {
  const picked = Array.prototype.slice
    .call(document.querySelectorAll('.share-pick:checked'))
    .map(function (box) { return box.value; });

  // 一个都没勾就分享全部：开学时"把这些班都给这位老师"是最常见的用法，
  // 而现在正好有一屋子班要选，让他逐个勾是没必要的摩擦。
  const uuids = picked.length > 0
    ? picked
    : Array.prototype.slice.call(document.querySelectorAll('.share-pick')).map(function (box) { return box.value; });

  if (uuids.length === 0) {
    toast('还没有教室可以分享。');
    return;
  }

  const result = await apiJson('/api/console/share', {
    method: 'POST',
    body: JSON.stringify({ uuids: uuids })
  });

  if (!result || !result.ok) {
    toast((result && result.error) || '生成分享链接失败。');
    return;
  }

  // 链接是凭据，所以给一个能直接复制的输入框，而不是只在提示条上闪一下。
  const link = result.url;
  document.getElementById('shareCount').textContent = result.count;
  document.getElementById('shareLink').value = link;
  document.getElementById('shareExpires').textContent = fmtTime(result.expiresAt);
  setBanner('shareError', '');
  showOverlay('shareOverlay');
}

function copyShareLink() {
  const input = document.getElementById('shareLink');

  if (!input) return;

  input.select();

  try {
    navigator.clipboard.writeText(input.value);
    toast('链接已复制，发给老师即可。');
  } catch (err) {
    // 复制失败（旧浏览器、没有权限）不算错误：输入框已经全选，
    // 手动 Ctrl+C 一样能用。
    toast('请按 Ctrl+C 复制选中的链接。');
  }
}

/* ---------- 集体喊话 ---------- */

function openBroadcast() {
  const input = document.getElementById('broadcastText');
  if (input) input.value = '';

  setBanner('broadcastError', '');
  showOverlay('broadcastOverlay');
  if (input) input.focus();
}

async function submitBroadcast() {
  const text = fieldValue('broadcastText').trim();

  if (!text) {
    setBanner('broadcastError', '请填写要朗读的内容。');
    return;
  }

  const result = await apiJson('/api/console/broadcast', {
    method: 'POST',
    body: JSON.stringify({ text: text })
  });

  if (result && result.ok) {
    hideOverlay('broadcastOverlay');

    // 一间都没有时也要说清楚：否则管理员会以为"发出去了"，
    // 而教室里其实什么都没发生。
    toast(result.count > 0
      ? result.message
      : '当前没有在线教室，没有发送。');
  } else {
    setBanner('broadcastError', (result && result.error) || '发送失败。');
  }
}

/* ---------- 改任教科目对话框 ---------- */

let subjectTarget = null;

/**
 * 按班级的科目：这位老师被授权的班级各给一个输入框。
 *
 * 只列被授权的班级，而不是全校所有教室：一位老师实际会去喊的就是这几个班，
 * 把五十间教室全铺出来，反而要找半天。
 */
function subjectClassroomRows(userId) {
  return (cachedBindings || [])
    .filter(b => b.userId === userId)
    .map(b => ({ uuid: b.uuid, name: b.classroomName }));
}

function openSubject(userId, name) {
  subjectTarget = userId;

  const user = (cachedUsers || []).find(u => u.id === userId);
  const byClassroom = (user && user.subjectByClassroom) || {};

  document.getElementById('subjectName').textContent = name;
  document.getElementById('subjectInput').value = (user && user.subject) || '';

  const rows = subjectClassroomRows(userId);
  const host = document.getElementById('subjectClassrooms');

  if (rows.length === 0) {
    clearNode(host);
    host.appendChild(make('p', {
      className: 'empty',
      text: '这位老师还没有被授权的班级 —— 按班级的科目' +
        '要等「教室」页把班级授权给他之后才有意义。没有单独指定的班级都用上面的默认科目。'
    }));
  } else {
    clearNode(host);
    for (const row of rows) {
      // 服务器存储时键的大小写按写入时的原样，比较要忽略大小写
      const key = Object.keys(byClassroom)
        .find(k => k.toLowerCase() === row.uuid.toLowerCase());
      const value = key ? byClassroom[key] : '';

      host.appendChild(make('label', {
        text: row.name,
        attrs: { for: 'subj-' + row.uuid }
      }));
      host.appendChild(make('input', {
        attrs: {
          id: 'subj-' + row.uuid,
          type: 'text',
          autocomplete: 'off',
          'data-uuid': row.uuid,
          placeholder: '留空＝用上面的默认科目',
          value: value || ''
        }
      }));
    }
  }

  setBanner('subjectError', '');
  document.getElementById('subjectOverlay').classList.remove('hidden');
  document.getElementById('subjectInput').focus();
}

function closeSubject() {
  subjectTarget = null;
  document.getElementById('subjectOverlay').classList.add('hidden');
}

async function submitSubject() {
  const value = document.getElementById('subjectInput').value.trim();

  const byClassroom = {};
  document.querySelectorAll('#subjectClassrooms input[data-uuid]').forEach(el => {
    const subject = el.value.trim();
    if (subject) {
      byClassroom[el.dataset.uuid] = subject;
    }
  });

  const result = await apiJson('/api/console/users/' + encodeURIComponent(subjectTarget) + '/subject', {
    method: 'POST',
    body: JSON.stringify({ value: value || null, byClassroom: byClassroom })
  });

  if (result && result.ok) {
    hideOverlay('subjectOverlay');
    subjectTarget = null;
    const perClass = Object.keys(byClassroom).length;
    toast(perClass > 0
      ? `已保存：默认科目「${value || '（空）'}」，另有 ${perClass} 个班单独指定。`
      : (value ? `已把任教科目改成「${value}」。` : '已清空任教科目。'));
    await loadUsers();
  } else {
    setBanner('subjectError', (result && result.error) || '修改失败。');
  }
}

/* ---------- 重置口令对话框 ---------- */

let resetTarget = null;

function openReset(userId, name) {
  resetTarget = userId;
  document.getElementById('resetName').textContent = name;
  document.getElementById('resetInput').value = '';
  setBanner('resetError', '');
  document.getElementById('resetOverlay').classList.remove('hidden');
  document.getElementById('resetInput').focus();
}

function closeReset() {
  resetTarget = null;
  document.getElementById('resetOverlay').classList.add('hidden');
}

async function submitReset() {
  const password = document.getElementById('resetInput').value;
  if (password.length < 6) {
    setBanner('resetError', '口令至少 6 位。');
    return;
  }

  const result = await apiJson('/api/console/password', {
    method: 'POST',
    body: JSON.stringify({ userId: resetTarget, newPassword: password })
  });

  if (result && result.ok) {
    closeReset();
    toast(result.message || '口令已重置。');
    await loadUsers();
  } else {
    setBanner('resetError', (result && result.error) || '重置失败。');
  }
}

/* ---------- 事件委托 ----------
 *
 * 页面里不再有任何内联 on* 属性，也不再拼接 HTML 字符串：
 * 动态文本一律用 textContent，属性一律用 setAttribute 写进 DOM，
 * HTML 解析器不会接触服务器返回的数据。这么做也让 CSP 可以收紧到
 * script-src 'self'：没有 nonce 时，内联脚本和内联事件处理器都会被
 * 浏览器拒绝。
 *
 * 按钮只声明"做什么"以及需要的数据，由下面这一处分发。
 */

const actions = {
  login: () => doLogin(),
  logout: () => doLogout(),
  tab: (el) => showTab(el.dataset.tab),

  'check-server-update': () => checkServerUpdate(),
  'apply-server-update': () => applyServerUpdate(),
  'open-server-update-page': () => {
    if (serverUpdatePageUrl) window.open(serverUpdatePageUrl, '_blank', 'noopener');
  },

  grant: (el) => openGrant(el.dataset.uuid, el.dataset.name),
  'delete-classroom': (el) => deleteClassroom(el.dataset.uuid, el.dataset.name),

  reset: (el) => openReset(el.dataset.id, el.dataset.name),
  'toggle-disabled': (el) => toggleDisabled(el.dataset.id, el.dataset.disabled === 'true'),

  // 角色只决定"有没有资格当班主任"，管哪几个班记在班级授权上
  'user-role': (el) => setUserRole(el.dataset.id, el.dataset.name, el.dataset.role),

  subject: (el) => openSubject(el.dataset.id, el.dataset.name),
  'close-subject': () => closeSubject(),
  'submit-subject': () => submitSubject(),

  revoke: (el) => revokeBinding(
    el.dataset.userId, el.dataset.uuid, el.dataset.userName, el.dataset.classroomName),

  'open-create-user': () => openCreateUser(),
  'close-create-user': () => hideOverlay('createUserOverlay'),
  'submit-create-user': () => submitCreateUser(),

  'open-import-users': () => openImportUsers(),
  'close-import': () => hideOverlay('importOverlay'),
  'submit-import': () => submitImportUsers(),

  shout: (el) => openShout(el.dataset.uuid, el.dataset.name),
  'close-shout': () => hideOverlay('shoutOverlay'),
  'submit-shout': () => submitShout(),

  'share-classrooms': () => shareClassrooms(),

  'open-broadcast': () => openBroadcast(),
  'close-broadcast': () => hideOverlay('broadcastOverlay'),
  'close-share': () => hideOverlay('shareOverlay'),
  'copy-share': () => copyShareLink(),
  'submit-broadcast': () => submitBroadcast(),

  'close-login-help': () => hideOverlay('loginHelpOverlay'),

  // 老师视图
  'teacher-shout': () => submitTeacherShout(),
  'teacher-clear': () => { document.getElementById('teacherText').value = ''; },
  'teacher-select-all': () => setTeacherSelection(true),
  'teacher-select-none': () => setTeacherSelection(false),
  'teacher-refresh': () => loadTeacherClassrooms(),

  // 呼叫（名单与模板由教师端同步到服务器）
  'call-preview': () => submitTeacherCall(true),
  'call-send': () => submitTeacherCall(false),
  'call-select-all': () => setCallSelection(true),
  'call-select-none': () => setCallSelection(false),
  'call-refresh': () => loadTeacherRoster(),

  // 名单（按班隔离：每个班一份，班主任还能设一份全班的）
  'roster-save': () => submitTeacherRoster(),
  'roster-refresh': () => loadTeacherRoster(),

  // 教室回复：标为已读 / 清空 / 播语音 / 要桌面通知的权限
  'reply-mark-all-read': () => markRepliesRead(),
  'reply-clear': () => clearReplies(),
  'reply-play': (el) => playReplyAudio(el.dataset.replyId),
  'reply-enable-notify': () => enableReplyNotify(),

  // 我的班级（班主任）：给这个班授权 / 收回，以及这个班统一的名单
  'head-teacher-refresh': () => loadHeadTeacherSection(),
  'head-teacher-grant': (el) => grantHeadTeacherTeacher(el.dataset.uuid, el.dataset.name),
  'head-teacher-revoke': (el) => revokeHeadTeacherBinding(
    el.dataset.uuid, el.dataset.userId, el.dataset.userName, el.dataset.classroomName),
  'head-teacher-roster-save': (el) => submitHeadTeacherRoster(el.dataset.uuid),

  'close-grant': () => closeGrant(),
  'submit-grant': () => submitGrant(),
  'close-reset': () => closeReset(),
  'submit-reset': () => submitReset(),
};

document.addEventListener('click', (event) => {
  const el = event.target.closest('[data-action]');
  if (!el) return;

  const handler = actions[el.dataset.action];
  if (!handler) return;

  event.preventDefault();
  handler(el);
});

/* ---------- 启动 ---------- */

(async function boot() {
  document.getElementById('password').addEventListener('keydown', e => {
    if (e.key === 'Enter') doLogin();
  });

  // 名单那一块的班级选择框：换班就换名单（连带把上个班勾过的学生清掉）
  document.getElementById('rosterClassroom').addEventListener('change', e => {
    switchRosterClassroom(e.target.value);
  });

  document.getElementById('sentryTelemetry').addEventListener('change', e => {
    saveTelemetrySetting(e.target.checked);
  });

  // 滚到回复面板就把它标成已读（点「全部标为已读」是另一条路，见 actions）
  document.addEventListener('scroll', onReplyScroll, { passive: true });

  // 刷新页面后尽量保持登录状态；令牌无效会被 api() 统一打回登录页
  const saved = sessionStorage.getItem('classshout_token');
  if (!saved) return;

  authToken = saved;
  try {
    currentUser = await apiJson('/api/auth/me');

    if (currentUser && currentUser.isAdmin) {
      await enterConsole();
    } else if (currentUser) {
      // 老师账号登进来是"给自己的班喊话"，不是"被拦在门外"
      await enterTeacherView();
    } else {
      showLogin();
    }
  } catch (e) {
    showLogin();
  }
})();
