/**
 * core/yaml-lite.js —— devloop.yml 的零依赖 YAML 子集解析 / 生成。
 *
 * 合同是整个系统里唯一「人手写、工具读」的文件：解析错了不会报错，只会静默改变每个工具的行为，
 * 所以这里的用例分三类：能往返（生成器写出去的必须读得回来）、子集外必须按行号报错（绝不猜）、
 * 生成器不许把会被读成别的类型的字符串裸着写出去。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseYaml, stringifyYaml, YamlError } from '../core/yaml-lite.js';

/** 解析必须抛 YamlError，且消息里带的是期望的那一行。 */
function expectError(text, line, pattern) {
  assert.throws(
    () => parseYaml(text),
    (err) => {
      assert.ok(err instanceof YamlError, `期望 YamlError，实际是 ${err?.name}: ${err?.message}`);
      assert.equal(err.line, line, `期望第 ${line} 行，实际第 ${err.line} 行：${err.message}`);
      assert.match(err.message, new RegExp(`第 ${line} 行`));
      if (pattern) assert.match(err.message, pattern);
      return true;
    },
    `应当拒绝：${JSON.stringify(text)}`,
  );
}

describe('yaml-lite 解析：支持的子集', () => {
  it('读回嵌套映射、序列与标量类型', () => {
    const doc = parseYaml(
      [
        '---',
        '# 顶部注释',
        'version: 1',
        'title: 仪表盘 widget  # 行尾注释',
        'url: http://host/a#b   # 只有空白后的 # 才是注释',
        'enabled: true',
        'disabled: false',
        'empty: null',
        'tilde: ~',
        'int: -42',
        'float: 3.5',
        'quoted: "a: b # c"',
        "single: 'it''s'",
        'flowSeq: [a, "b, c", 1, true]',
        'flowMap: { k: v, n: 2 }',
        'emptySeq: []',
        'emptyMap: {}',
        'nested:',
        '  list:',
        '    - one',
        '    - two',
        '  sameIndent:',
        '  - x',
        '  - y',
        '  deeper:',
        '    key: value',
        'objs:',
        '  - id: a',
        '    re: ^a$',
        '    reFlags: i',
        '  - id: b',
        '    re: b',
        'blank:',
      ].join('\n'),
    );
    assert.deepEqual(doc, {
      version: 1,
      title: '仪表盘 widget',
      url: 'http://host/a#b',
      enabled: true,
      disabled: false,
      empty: null,
      tilde: null,
      int: -42,
      float: 3.5,
      quoted: 'a: b # c',
      single: "it's",
      flowSeq: ['a', 'b, c', 1, true],
      flowMap: { k: 'v', n: 2 },
      emptySeq: [],
      emptyMap: {},
      nested: {
        list: ['one', 'two'],
        sameIndent: ['x', 'y'],
        deeper: { key: 'value' },
      },
      objs: [
        { id: 'a', re: '^a$', reFlags: 'i' },
        { id: 'b', re: 'b' },
      ],
      blank: null,
    });
  });

  it('空文档 / 只有注释 → null；BOM 与 CRLF 不影响结果', () => {
    assert.equal(parseYaml(''), null);
    assert.equal(parseYaml('# 只有注释\n\n'), null);
    assert.deepEqual(parseYaml('\uFEFFversion: 1\r\nprojects:\r\n  a:\r\n    dir: x\r\n'), { version: 1, projects: { a: { dir: 'x' } } });
  });

  it('序列里的映射：第一对键值跟在 - 后面，其余键缩进对齐', () => {
    const doc = parseYaml(['steps:', '  - action: 打开页面', '    expected: 列表出现', '  - action: 截图', '    expected: null'].join('\n'));
    assert.deepEqual(doc, {
      steps: [
        { action: '打开页面', expected: '列表出现' },
        { action: '截图', expected: null },
      ],
    });
  });
});

describe('yaml-lite 解析：子集外按行号报错（绝不猜）', () => {
  it('缩进里的 Tab', () => {
    expectError('a:\n\tb: 1\n', 2, /Tab/);
  });

  it('块标量 | 与 >', () => {
    expectError('a: |\n  text\n', 1, /块标量/);
    expectError('a: >\n  text\n', 1, /块标量/);
    expectError('items:\n  - |\n    text\n', 2, /块标量/);
  });

  it('锚点 / 别名 / 标签 / 指令 / 复杂键', () => {
    expectError('a: &anchor 1\n', 1, /锚点/);
    expectError('a: *alias\n', 1, /别名/);
    expectError('a: !!str 1\n', 1, /标签/);
    expectError('%YAML 1.2\n---\na: 1\n', 1, /指令/);
    expectError('? [a, b]\n: 1\n', 1, /复杂键/);
  });

  it('多文档与文档结束符', () => {
    expectError('a: 1\n---\nb: 2\n', 2, /多文档/);
    expectError('a: 1\n...\n', 2, /结束符/);
  });

  it('重复的键（块映射、序列项映射、流式映射）', () => {
    expectError('a: 1\na: 2\n', 2, /重复的键：a/);
    expectError('projects:\n  x:\n    dir: a\n    dir: b\n', 4, /重复的键：dir/);
    expectError('items:\n  - id: 1\n    id: 2\n', 3, /重复的键：id/);
    expectError('a: { k: 1, k: 2 }\n', 1, /重复的键：k/);
  });

  it('引号没有闭合', () => {
    expectError('a: "abc\n', 1, /引号没有闭合/);
    expectError("a: 'abc\n", 1, /引号没有闭合/);
    expectError('a: "abc" def\n', 1, /双引号标量后面还有内容/);
    expectError('a: [1, "x]\n', 1, /引号没有闭合/);
    expectError('a: { k: \'v }\n', 1, /引号没有闭合/);
  });

  it('流式集合的括号', () => {
    expectError('a: [1, 2\n', 1, /缺少 \]/);
    expectError('a: { k: 1\n', 1, /缺少 \}/);
    expectError('a: [1, 2]]\n', 1, /后面还有内容/);
    expectError('a: [1, 2} ]\n', 1, /括号没有配平/);
  });

  it('缩进不一致 / 既不是键值也不是序列项 / 块没有闭合', () => {
    expectError('a:\n  b: 1\n   c: 2\n', 3, /缩进不一致/);
    expectError('a: 1\n  b: 2\n', 2, /缩进不一致/);
    expectError('a: 1\n- b\n', 2, /缩进结构没有闭合/);
    expectError('just text\n', 1, /既不是 key: value/);
    expectError('items:\n  - a\n   - b\n', 3, /缩进不一致/);
    expectError('items:\n  - - a\n', 2, /行内嵌套序列/);
  });

  it('双引号标量的转义不合法', () => {
    expectError('a: "\\q"\n', 1, /转义不合法/);
  });
});

describe('yaml-lite 生成：往返且不裸写会被读错的字符串', () => {
  const TRICKY = [
    '',
    ' ',
    '  leading',
    'trailing  ',
    'true',
    'false',
    'null',
    '~',
    'y',
    'n',
    'yes',
    'No',
    'ON',
    'off',
    '1',
    '1.0',
    '-3',
    '+5',
    '.inf',
    '.nan',
    '2026-01-01',
    '12:30',
    '0x1f',
    '1e3',
    '-',
    '- item',
    '? key',
    ': value',
    'a: b',
    'a:b',
    'a:',
    'key:',
    '[bracket]',
    '{brace}',
    '#hash',
    'a #hash',
    'a#hash',
    '&anchor',
    '*alias',
    '!tag',
    '|pipe',
    '>fold',
    '%directive',
    '@at',
    '`tick`',
    '"double"',
    "'single'",
    "it's",
    'back\\slash',
    'tab\tinside',
    'line\nbreak',
    'cr\rreturn',
    'ctrl\u0001char',
    'del\u007fchar',
    'http://host/a#b',
    'C:\\Users\\x',
    '{dir}/bin/{apk}',
    '$HOME',
    'a,b',
    'a, b',
    '中文 标量',
    '中文：带全角冒号',
    'net10.0',
    'dotnet build Kirara_Server_APP.csproj -c Debug -f net10.0 --nologo',
    'kirara[_\\s-]*server[_\\s-]*app',
    '/^a$/i',
    'x'.repeat(300),
  ];

  it('每条刁钻字符串都能原样读回', () => {
    const bad = [];
    for (const s of TRICKY) {
      const back = parseYaml(stringifyYaml({ k: s }));
      if (back?.k !== s) bad.push({ s, back: back?.k });
    }
    assert.deepEqual(bad, []);
    // 序列项、映射键两个位置同样不能丢。
    const asItem = parseYaml(stringifyYaml({ list: TRICKY })).list;
    assert.deepEqual(asItem, TRICKY);
    for (const s of TRICKY) {
      const doc = parseYaml(stringifyYaml({ [s]: 1 }));
      assert.equal(doc[s], 1, `键被读成了别的：${JSON.stringify(s)}`);
    }
  });

  it('嵌套结构、数组套数组、空集合、null / 布尔 / 数字往返', () => {
    const value = {
      version: 1,
      safetyRules: ['a', 'b'],
      projects: {
        alpha: {
          dir: 'alpha_app',
          build: { cmd: 'node', args: ['-e', "console.log('ok')"] },
          platforms: { default: { platforms: ['darwin', 'linux'], label: 'Alpha' } },
          docRules: [{ id: 'ui', re: 'a|b', reFlags: 'i', docs: ['docs/a.md'], why: 'x' }],
          verify: { steps: [{ action: '打开', expected: null }] },
          emptyList: [],
          emptyMap: {},
          nothing: null,
          on: true,
          off: false,
          num: -1.5,
          matrix: [
            [1, 2],
            [3],
          ],
        },
      },
    };
    assert.deepEqual(parseYaml(stringifyYaml(value)), value);
    assert.deepEqual(parseYaml(stringifyYaml({ list: [{ a: 1, b: { c: [1, { d: 2 }] } }] })), { list: [{ a: 1, b: { c: [1, { d: 2 }] } }] });
  });

  it('会被读成布尔 / 空值 / 数字的字符串一律加引号', () => {
    for (const s of ['true', 'False', 'NULL', '~', 'y', 'N', 'yes', 'no', 'On', 'off', '1', '-1', '+1', '.5', '1.2.3', '2026-01-01']) {
      const line = stringifyYaml({ k: s }).trim();
      assert.match(line, /^k: ['"]/, `${JSON.stringify(s)} 不该裸写：${line}`);
    }
    // 对照组：一眼就是字符串的保持裸写（生成的文件要给人读）。
    for (const s of ['net10.0', 'dotnet build x -c Debug', '中文 标题', 'kirara[_\\s-]*app', 'http://host/a#b', 'a#b', 'a:b', 'x'.repeat(40)]) {
      const line = stringifyYaml({ k: s }).trim();
      assert.equal(line, `k: ${s}`);
    }
  });

  it('指示符打头的字符串绝不裸写', () => {
    for (const s of ['-', '- x', '?', '? x', ':', ': x', ',', '[', ']', '{', '}', '#', '&', '*', '!', '|', '>', '%', '@', '`', '"', "'", ' x']) {
      const line = stringifyYaml({ k: s }).trim();
      assert.notEqual(line, `k: ${s}`, `${JSON.stringify(s)} 裸写会被读成结构`);
      assert.equal(parseYaml(line).k, s);
    }
  });
});
