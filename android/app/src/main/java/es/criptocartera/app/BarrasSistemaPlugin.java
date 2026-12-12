package es.criptocartera.app;

import android.app.Activity;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.view.Window;

import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Barras del sistema (estado y navegación): fondo y color de iconos.
 * La app está a pantalla completa con márgenes, así que las barras muestran
 * el fondo de la ventana; el tema de la app puede no coincidir con el del
 * dispositivo y, sin esto, quedan iconos blancos sobre fondo blanco.
 */
@CapacitorPlugin(name = "BarrasSistema")
public class BarrasSistemaPlugin extends Plugin {

    @PluginMethod
    public void estilo(PluginCall call) {
        boolean claro = Boolean.TRUE.equals(call.getBoolean("claro"));
        String fondo = call.getString("fondo");
        Activity activity = getActivity();
        if (activity == null) {
            call.reject("sin actividad");
            return;
        }
        activity.runOnUiThread(() -> {
            Window ventana = activity.getWindow();
            WindowInsetsControllerCompat controlador =
                WindowCompat.getInsetsController(ventana, ventana.getDecorView());
            controlador.setAppearanceLightStatusBars(claro);
            controlador.setAppearanceLightNavigationBars(claro);
            if (fondo != null) {
                try {
                    int color = Color.parseColor(fondo.trim());
                    // En Android 15 los colores de barra se ignoran (transparencia forzada):
                    // lo que se ve detrás es el fondo de la propia ventana
                    ventana.setStatusBarColor(color);
                    ventana.setNavigationBarColor(color);
                    ventana.setBackgroundDrawable(new ColorDrawable(color));
                } catch (IllegalArgumentException ignorada) {
                    // color no reconocido: se mantiene el actual
                }
            }
            call.resolve();
        });
    }
}
