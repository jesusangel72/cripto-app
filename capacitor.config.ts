import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'es.criptocartera.app',
  appName: 'Cripto Cartera Fiscal FIFO',
  webDir: 'dist',
  plugins: {
    // Las peticiones HTTP de la app salen por la pila nativa de Android:
    // sin restricciones CORS al hablar con Binance y los exploradores.
    CapacitorHttp: { enabled: true },
  },
  android: {
    backgroundColor: '#0b0f17',
    // Android 15 impone pantalla completa: evita que la barra de estado tape la cabecera
    adjustMarginsForEdgeToEdge: 'auto',
  },
};

export default config;
