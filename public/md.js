/**
 * 极简 Markdown 渲染器（零依赖，浏览器 + Node 共用）
 *
 * 只做批注规则里真正会用到的几样：表格、加粗、行内代码、列表、换行。
 * 为什么自己写而不引库：这个项目一直是零 npm 依赖，批注稿导出后是单文件 HTML，
 * 引一个 md 库就得把它一起内联进导出稿。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AnnoMD = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function inline(s) {
    var out = esc(s);
    out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
    out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    return out;
  }

  function splitRow(line) {
    var s = String(line).trim();
    if (s.charAt(0) === '|') s = s.slice(1);
    if (s.charAt(s.length - 1) === '|') s = s.slice(0, -1);
    return s.split('|').map(function (c) { return c.trim(); });
  }

  function isDivider(line) {
    return /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(line) && /-/.test(line);
  }

  // md 文本 → HTML
  function render(mdText) {
    var lines = String(mdText || '').replace(/\r\n/g, '\n').split('\n');
    var out = [];
    var i = 0;
    while (i < lines.length) {
      var line = lines[i];

      // 表格：当前行含 |，下一行是分隔行
      if (line.indexOf('|') >= 0 && i + 1 < lines.length && isDivider(lines[i + 1])) {
        var head = splitRow(line);
        var rows = [];
        i += 2;
        while (i < lines.length && lines[i].trim() && lines[i].indexOf('|') >= 0) {
          rows.push(splitRow(lines[i]));
          i++;
        }
        out.push(
          '<table class="md-table"><thead><tr>' +
          head.map(function (h) { return '<th>' + inline(h) + '</th>'; }).join('') +
          '</tr></thead><tbody>' +
          rows.map(function (r) {
            return '<tr>' + r.map(function (c) { return '<td>' + inline(c) + '</td>'; }).join('') + '</tr>';
          }).join('') +
          '</tbody></table>'
        );
        continue;
      }

      // 无序列表
      if (/^\s*[-*+]\s+/.test(line)) {
        var ul = [];
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          ul.push(lines[i].replace(/^\s*[-*+]\s+/, ''));
          i++;
        }
        out.push('<ul>' + ul.map(function (x) { return '<li>' + inline(x) + '</li>'; }).join('') + '</ul>');
        continue;
      }

      // 有序列表
      if (/^\s*\d+[.)]\s+/.test(line)) {
        var ol = [];
        while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
          ol.push(lines[i].replace(/^\s*\d+[.)]\s+/, ''));
          i++;
        }
        out.push('<ol>' + ol.map(function (x) { return '<li>' + inline(x) + '</li>'; }).join('') + '</ol>');
        continue;
      }

      if (!line.trim()) { i++; continue; }

      // 普通段落：连续几行合成一段，段内换行保留
      var para = [];
      while (i < lines.length && lines[i].trim() &&
             lines[i].indexOf('|') < 0 &&
             !/^\s*[-*+]\s+/.test(lines[i]) &&
             !/^\s*\d+[.)]\s+/.test(lines[i])) {
        para.push(lines[i]);
        i++;
      }
      if (para.length) out.push('<p>' + para.map(inline).join('<br>') + '</p>');
    }
    return out.join('');
  }

  // 结构化表格 → md 表格文本（迁移旧数据、粘贴 Excel 都走这里）
  function fromGrid(columns, rows) {
    var cols = (columns || []).map(function (c) { return String(c == null ? '' : c).replace(/\|/g, '\\|').replace(/\n/g, ' '); });
    var body = (rows || []).map(function (r) {
      return (r.cells || r || []).map(function (c) {
        return String(c == null ? '' : c).replace(/\|/g, '\\|').replace(/\n/g, ' ');
      });
    });
    if (!cols.length && body.length) cols = body[0].map(function (_, i) { return '列' + (i + 1); });
    var width = Math.max(cols.length, body.reduce(function (m, r) { return Math.max(m, r.length); }, 0));
    while (cols.length < width) cols.push('');
    var line = function (cells) {
      var c = cells.slice();
      while (c.length < width) c.push('');
      return '| ' + c.join(' | ') + ' |';
    };
    return [line(cols), '| ' + cols.map(function () { return '---'; }).join(' | ') + ' |']
      .concat(body.map(line)).join('\n');
  }

  // 旧结构的 a.table → md
  function fromTable(tbl) {
    if (!tbl) return '';
    return fromGrid(tbl.columns || [], tbl.rows || []);
  }

  // 判断文本里是否已经有 md 表格
  function hasTable(mdText) {
    var lines = String(mdText || '').split('\n');
    for (var i = 1; i < lines.length; i++) {
      if (lines[i].indexOf('|') >= 0 && isDivider(lines[i]) && lines[i - 1].indexOf('|') >= 0) return true;
    }
    return false;
  }

  // HTML 表格 / TSV 文本 → md（粘贴时用）
  function fromClipboard(text) {
    var s = String(text || '');
    if (/<table[\s>]/i.test(s)) return fromHtmlTable(s);
    if (/\t/.test(s) && s.split('\n').length >= 2) {
      var rows = s.replace(/\r/g, '').split('\n').filter(function (l) { return l.trim(); })
        .map(function (l) { return l.split('\t'); });
      var cols = rows.shift() || [];
      return fromGrid(cols, rows.map(function (r) { return { cells: r }; }));
    }
    return '';
  }

  function fromHtmlTable(html) {
    var rows = [];
    var trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    var m;
    while ((m = trRe.exec(html))) {
      var cells = [];
      var tdRe = /<(td|th)[^>]*>([\s\S]*?)<\/\1>/gi;
      var c;
      while ((c = tdRe.exec(m[1]))) {
        cells.push(String(c[2]).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
      }
      if (cells.length) rows.push(cells);
    }
    if (!rows.length) return '';
    var cols = rows.shift();
    return fromGrid(cols, rows.map(function (r) { return { cells: r }; }));
  }

  return { render: render, fromGrid: fromGrid, fromTable: fromTable, fromClipboard: fromClipboard, hasTable: hasTable, esc: esc };
});
