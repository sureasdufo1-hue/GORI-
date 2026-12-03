const args = process.argv.slice(2);

try {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log('Usage: node scripts/dashboard.mjs [--port <0-65535>]');
    console.log('Open the printed loopback address in a browser. The default port is selected automatically.');
  } else {
    if (args.length && (args.length !== 2 || args[0] !== '--port' || !/^\d{1,5}$/.test(args[1]) || Number(args[1]) > 65535)) {
      throw new Error('Expected --port followed by a number from 0 to 65535. Use --help for usage.');
    }
    const {listenDashboard} = await import('../src/dashboard-server.mjs');
    const {url} = await listenDashboard({port:Number(args[1] ?? 0)});
    console.log(url);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
