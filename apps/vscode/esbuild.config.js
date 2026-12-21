const nxNative = require.resolve('nx/src/native');

module.exports = {
  mainFields: ['module', 'main'],
  outExtension: { '.js': '.js' },
  treeShaking: true,
  loader: { '.node': 'dataurl' },
  logLevel: 'error',
  plugins: [
    {
      name: 'exclude-nx-native',
      setup(build) {
        // The migration fallback imports Nx's daemon client at module load.
        // IS_WASM selects its JS client. Workspace Nx loads its own bindings.
        build.onLoad({ filter: /index\.js$/ }, ({ path }) => {
          if (path === nxNative)
            return { contents: 'module.exports = { IS_WASM: true };' };
        });
      },
    },
  ],
};
