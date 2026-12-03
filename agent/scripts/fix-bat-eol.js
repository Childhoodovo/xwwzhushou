// 把 .bat / .cmd 统一转成 CRLF：cmd.exe 只认 CRLF，LF 结尾会被误解析成「把中文当命令执行」。
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const files = [];

function walk(dir, depth = 0) {
  if (depth > 3) return;
  fs.readdirSync(dir, { withFileTypes: true }).forEach((entry) => {
    if (entry.name === 'node_modules' || entry.name.startsWith('.git')) return;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, depth + 1);
      return;
    }
    if (/\.(bat|cmd)$/i.test(entry.name)) files.push(full);
  });
}

walk(ROOT);

files.forEach((file) => {
  const buffer = fs.readFileSync(file);
  const nonAscii = buffer.filter((byte) => byte > 127).length;
  const text = buffer.toString('utf8').replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
  fs.writeFileSync(file, text, 'ascii');
  console.log(`${path.relative(ROOT, file)} → CRLF，非 ASCII 字节 ${nonAscii}`);
});

if (!files.length) console.log('没有找到 .bat / .cmd 文件');
