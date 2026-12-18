try {
  process.loadEnvFile('.env');
} catch {
  // Tes tetap dapat memakai variabel environment dari CI.
}
