import { parseArgs } from 'node:util';
import { Deployment, validateImage } from './deployment.mjs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const { positionals, values } = parseArgs({ allowPositionals: true, options: {
  directory: { type: 'string' }, image: { type: 'string' }, 'public-url': { type: 'string' }, certificate: { type: 'string' }, key: { type: 'string' },
  email: { type: 'string' }, org: { type: 'string' }, name: { type: 'string' }, 'http-port': { type: 'string' }, bind: { type: 'string' }, file: { type: 'string' },
} });
const command = positionals[0];
try {
  if (positionals.length !== 1 || !['init', 'build', 'up', 'rollback', 'status', 'backup', 'restore-check'].includes(command)) throw new Error('Usage: npm run deploy -- <init|build|up|rollback|status|backup|restore-check> --directory <部署目录>');
  const allowed = { init: ['directory', 'public-url', 'certificate', 'key', 'email', 'org', 'name', 'http-port', 'bind'], build: ['image'], up: ['directory', 'image'], rollback: ['directory'], status: ['directory'], backup: ['directory'], 'restore-check': ['directory', 'file'] };
  if (Object.keys(values).some(key => !allowed[command].includes(key))) throw new Error('当前命令不支持这些参数');
  if (command === 'build') {
    validateImage(values.image);
    execFileSync('docker', ['build', '--tag', values.image, '.'], { cwd: fileURLToPath(new URL('../', import.meta.url)), stdio: 'inherit' });
  } else {
    if (!values.directory) throw new Error('必须指定 --directory');
    const deployment = new Deployment(values.directory, { log: value => process.stdout.write(value + '\n') });
    if (command === 'init') {
      if (!values['public-url'] || !values.certificate || !values.key || !values.email) throw new Error('init 需要 --public-url --certificate --key --email');
      deployment.initialize({ publicUrl: values['public-url'], certificate: values.certificate, key: values.key, email: values.email, org: values.org, name: values.name, httpPort: values['http-port'], bind: values.bind });
      process.stdout.write('部署目录已初始化。首管理员初始密码保存在该目录的 bootstrap-password 文件。\n');
    } else {
      deployment.state();
      if (command === 'up') await deployment.up(values.image);
      if (command === 'rollback') await deployment.rollback();
      if (command === 'status') process.stdout.write(JSON.stringify(deployment.state(), null, 2) + '\n');
      if (command === 'backup') process.stdout.write(await deployment.backup() + '\n');
      if (command === 'restore-check') {
        if (!values.file) throw new Error('restore-check 需要 --file');
        process.stdout.write(JSON.stringify(await deployment.restoreCheck(values.file)) + '\n');
      }
    }
  }
} catch (error) { process.stderr.write((error instanceof Error ? error.message : '部署命令失败') + '\n'); process.exitCode = 1; }
