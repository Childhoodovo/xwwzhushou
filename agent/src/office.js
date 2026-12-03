const fs = require('fs');
const path = require('path');
const { runPowerShell } = require('./platform');

/**
 * WPS / Office 文档读写（走本机 COM，WPS 优先，没装 WPS 自动退到 Office）。
 *
 * 只做文档级操作：读文字、新建、追加、全文替换、导出 PDF、打印。
 * 所有路径都由调用方先过沙箱，这里只负责跟 COM 打交道。
 */

const TYPE_BY_EXT = {
  '.doc': 'word',
  '.docx': 'word',
  '.wps': 'word',
  '.xls': 'excel',
  '.xlsx': 'excel',
  '.et': 'excel',
  '.csv': 'excel',
  '.ppt': 'ppt',
  '.pptx': 'ppt',
  '.dps': 'ppt'
};

const MAX_OUTPUT = 3800;

function psString(value) {
  return `'${String(value == null ? '' : value).replace(/'/g, "''")}'`;
}

function truncate(text, limit = MAX_OUTPUT) {
  const value = String(text == null ? '' : text);
  return value.length > limit ? `${value.slice(0, limit)}\n…（已截断，共 ${value.length} 字符）` : value;
}

function docType(file) {
  return TYPE_BY_EXT[path.extname(String(file || '')).toLowerCase()] || '';
}

/** WPS 的 ProgID 优先，找不到再试 Microsoft Office 的 */
function appLines(type) {
  const candidates = {
    word: ['Kwps.Application', 'Word.Application'],
    excel: ['Ket.Application', 'Excel.Application'],
    ppt: ['Kwpp.Application', 'PowerPoint.Application']
  }[type] || [];

  return [
    `$app = $null`,
    ...candidates.map((progId) => [
      `if (-not $app) {`,
      `  try { $app = New-Object -ComObject ${progId} } catch { }`,
      `}`
    ].join('\n')),
    `if (-not $app) { throw '这台电脑上没有找到 WPS 或 Office，先装 WPS 再试' }`
  ];
}

function cleanupLines(type) {
  if (type === 'word') return ['try { $doc.Close($false) } catch {}'];
  if (type === 'excel') return ['try { $wb.Close($false) } catch {}'];
  if (type === 'ppt') return ['try { $pres.Close() } catch {}'];
  return [];
}

/** 读文档正文：Word 读全文，Excel 读前 200 行 × 20 列（Tab 分隔），PPT 读每页文本框 */
async function readDocument(file) {
  const type = docType(file);
  if (!type) throw new Error('只支持 Word/Excel/PPT 文档（doc/docx/xls/xlsx/ppt/pptx 等）');
  if (!fs.existsSync(file)) throw new Error(`文件不存在：${file}`);

  const lines = [appLines(type).join('\n'), `$path = ${psString(file)}`];

  if (type === 'word') {
    lines.push(
      '$app.Visible = $false',
      '$doc = $app.Documents.Open($path, $false, $true)',
      'Write-Output ([string]$doc.Content.Text)',
      'try { $doc.Close($false) } catch {}'
    );
  } else if (type === 'excel') {
    lines.push(
      '$app.Visible = $false',
      '$wb = $app.Workbooks.Open($path, 0, $true)',
      '$ws = $wb.Worksheets.Item(1)',
      '$rows = [Math]::Min([int]$ws.UsedRange.Rows.Count, 200)',
      '$cols = [Math]::Min([int]$ws.UsedRange.Columns.Count, 20)',
      '$out = New-Object System.Collections.ArrayList',
      'for ($r = 1; $r -le $rows; $r++) {',
      '  $cells = @()',
      '  for ($c = 1; $c -le $cols; $c++) { $cells += [string]$ws.Cells.Item($r, $c).Text }',
      '  [void]$out.Add(($cells -join "`t"))',
      '}',
      'Write-Output ($out -join "`r`n")',
      'try { $wb.Close($false) } catch {}'
    );
  } else {
    lines.push(
      '$pres = $app.Presentations.Open($path, $true, $false, $false)',
      '$out = New-Object System.Collections.ArrayList',
      '$index = 0',
      'foreach ($slide in $pres.Slides) {',
      '  $index++',
      '  [void]$out.Add("--- 第 $index 页 ---")',
      '  foreach ($shape in $slide.Shapes) {',
      '    if ($shape.HasTextFrame -eq -1 -and $shape.TextFrame.HasText -eq -1) {',
      '      [void]$out.Add([string]$shape.TextFrame.TextRange.Text)',
      '    }',
      '  }',
      '}',
      'Write-Output ($out -join "`r`n")',
      'try { $pres.Close() } catch {}'
    );
  }

  lines.push('$app.Quit()');
  const text = await runPowerShell(lines.join('\n'), { timeoutMs: 120000 });
  return truncate(`文档：${file}\n\n${String(text || '').trim() || '(没有读到文字内容)'}`);
}

/**
 * 改文档 / 导出 / 打印。
 *
 * op：
 *   create     新建（Word 写文字、Excel 按 Tab 分行列、PPT 只建空白）
 *   append     末尾追加（Word 段落、Excel 行）
 *   replace    全文替换（Word 支持 find/value，Excel/PPT 不支持）
 *   exportPdf  导出 PDF（默认同目录同名）
 *   print      打印
 */
async function editDocument(file, op, payload = {}) {
  const type = docType(file);
  if (!type) throw new Error('只支持 Word/Excel/PPT 文档（doc/docx/xls/xlsx/ppt/pptx 等）');

  const text = String(payload.text || '');
  const savePath = String(payload.savePath || '').trim();

  if (op === 'create') {
    if (fs.existsSync(file) && payload.overwrite !== true) {
      throw new Error(`文件已存在：${file}（要覆盖就把 overwrite 设为 true）`);
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } else if (!['exportPdf', 'print'].includes(op) && !fs.existsSync(file)) {
    throw new Error(`文件不存在：${file}`);
  }

  const lines = [appLines(type).join('\n'), `$path = ${psString(file)}`, '$app.Visible = $false'];
  let result = '';

  if (type === 'word') {
    if (op === 'create') {
      lines.push(
        '$doc = $app.Documents.Add()',
        `$doc.Content.Text = ${psString(text)}`,
        '$doc.SaveAs2($path)',
        'try { $doc.Close($false) } catch {}'
      );
      result = `已新建 Word 文档：${file}`;
    } else if (op === 'append') {
      lines.push(
        '$doc = $app.Documents.Open($path, $false, $false)',
        `$doc.Content.InsertAfter("\`r\`n" + ${psString(text)})`,
        '$doc.Save()',
        'try { $doc.Close($false) } catch {}'
      );
      result = `已在末尾追加内容：${file}`;
    } else if (op === 'replace') {
      const find = String(payload.find || '');
      if (!find) throw new Error('替换要同时给 find（原文字）和 text（新文字）');
      lines.push(
        '$doc = $app.Documents.Open($path, $false, $false)',
        '$find = $doc.Content.Find',
        `$find.Text = ${psString(find)}`,
        `$find.Replacement.Text = ${psString(text)}`,
        '$find.Forward = $true',
        '$find.Wrap = 1',
        '$find.Execute([ref]$null, [ref]$null, [ref]$null, [ref]$null, [ref]$null, [ref]$null, [ref]$null, [ref]$null, [ref]$null, [ref]$null, 2)',
        '$doc.Save()',
        'try { $doc.Close($false) } catch {}'
      );
      result = `已替换「${find}」：${file}`;
    } else if (op === 'exportPdf') {
      const target = savePath || file.replace(/\.[^.]+$/, '') + '.pdf';
      lines.push(
        '$doc = $app.Documents.Open($path, $false, $true)',
        `$doc.ExportAsFixedFormat(${psString(target)}, 17)`,
        'try { $doc.Close($false) } catch {}'
      );
      result = `已导出 PDF：${target}`;
    } else if (op === 'print') {
      lines.push(
        '$doc = $app.Documents.Open($path, $false, $true)',
        '$doc.PrintOut()',
        'try { $doc.Close($false) } catch {}'
      );
      result = `已发送到打印机：${file}`;
    }
  } else if (type === 'excel') {
    if (op === 'create') {
      const rows = text.split(/\r?\n/).filter((line) => line.trim()).slice(0, 500);
      lines.push(
        '$wb = $app.Workbooks.Add()',
        '$ws = $wb.Worksheets.Item(1)',
        '$rows = @()',
        ...rows.map((line) => `$rows += ,@(${line.split('\t').map((cell) => psString(cell)).join(', ')})`),
        'for ($r = 0; $r -lt $rows.Count; $r++) {',
        '  for ($c = 0; $c -lt $rows[$r].Count; $c++) { $ws.Cells.Item($r + 1, $c + 1).Value2 = $rows[$r][$c] }',
        '}',
        '$wb.SaveAs($path)',
        'try { $wb.Close($false) } catch {}'
      );
      result = `已新建 Excel：${file}`;
    } else if (op === 'append') {
      const rows = text.split(/\r?\n/).filter((line) => line.trim()).slice(0, 500);
      lines.push(
        '$wb = $app.Workbooks.Open($path)',
        '$ws = $wb.Worksheets.Item(1)',
        '$start = [int]$ws.UsedRange.Rows.Count + 1',
        '$rows = @()',
        ...rows.map((line) => `$rows += ,@(${line.split('\t').map((cell) => psString(cell)).join(', ')})`),
        'for ($r = 0; $r -lt $rows.Count; $r++) {',
        '  for ($c = 0; $c -lt $rows[$r].Count; $c++) { $ws.Cells.Item($start + $r, $c + 1).Value2 = $rows[$r][$c] }',
        '}',
        '$wb.Save()',
        'try { $wb.Close($false) } catch {}'
      );
      result = `已追加 ${rows.length} 行：${file}`;
    } else if (op === 'exportPdf') {
      const target = savePath || file.replace(/\.[^.]+$/, '') + '.pdf';
      lines.push(
        '$wb = $app.Workbooks.Open($path, 0, $true)',
        `$wb.ExportAsFixedFormat(0, ${psString(target)})`,
        'try { $wb.Close($false) } catch {}'
      );
      result = `已导出 PDF：${target}`;
    } else if (op === 'print') {
      lines.push(
        '$wb = $app.Workbooks.Open($path, 0, $true)',
        '$wb.PrintOut()',
        'try { $wb.Close($false) } catch {}'
      );
      result = `已发送到打印机：${file}`;
    } else if (op === 'replace') {
      throw new Error('Excel 暂不支持全文替换，用「读出来 → 新建覆盖」的方式改');
    }
  } else {
    if (op === 'create') {
      lines.push(
        '$pres = $app.Presentations.Add()',
        `$pres.SaveAs(${psString(file)})`,
        'try { $pres.Close() } catch {}'
      );
      result = `已新建空白 PPT：${file}`;
    } else if (op === 'exportPdf') {
      const target = savePath || file.replace(/\.[^.]+$/, '') + '.pdf';
      lines.push(
        '$pres = $app.Presentations.Open($path, $true, $false, $false)',
        `$pres.SaveAs(${psString(target)}, 32)`,
        'try { $pres.Close() } catch {}'
      );
      result = `已导出 PDF：${target}`;
    } else if (op === 'print') {
      lines.push(
        '$pres = $app.Presentations.Open($path, $true, $false, $false)',
        '$pres.PrintOut()',
        'try { $pres.Close() } catch {}'
      );
      result = `已发送到打印机：${file}`;
    } else {
      throw new Error('PPT 只支持 create / exportPdf / print');
    }
  }

  lines.push('$app.Quit()');
  await runPowerShell(lines.join('\n'), { timeoutMs: 120000 });
  return result;
}

module.exports = { readDocument, editDocument, docType };
