// docker exec demo-feloza-api node chaos.mjs errors on
const [, , key, state = 'on'] = process.argv;
const response = await fetch(`http://127.0.0.1:9000/${key}/${state}`);
process.stdout.write(await response.text());
process.exitCode = response.ok ? 0 : 1;
