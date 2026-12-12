package es.criptocartera.app;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.Intent;
import android.net.Uri;
import android.os.ParcelFileDescriptor;

import androidx.activity.result.ActivityResult;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.ByteArrayOutputStream;
import java.io.FileInputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;

/**
 * Selector de archivos de texto que lee el contenido con ContentResolver.
 * El <input type="file"> del WebView trunca o vacía los archivos que vienen
 * de proveedores en la nube (Dropbox, Drive...) cuando no informan bien del
 * tamaño, y el JSON importado deja de ser válido.
 */
@CapacitorPlugin(name = "LectorArchivos")
public class LectorArchivosPlugin extends Plugin {

    @PluginMethod
    public void elegirTexto(PluginCall call) {
        // GET_CONTENT (lectura puntual) y no OPEN_DOCUMENT (acceso persistente): en Samsung,
        // OPEN_DOCUMENT desde Recientes/Descargas devuelve URIs content://media/... que su
        // MediaProvider no deja leer ("com.samsung.android.providers.media has no access to...")
        Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        // Sin filtro de tipo: muchos proveedores declaran los .json como application/octet-stream
        intent.setType("*/*");
        startActivityForResult(call, intent, "alElegir");
    }

    @ActivityCallback
    private void alElegir(PluginCall call, ActivityResult resultado) {
        if (call == null) return;
        Intent datos = resultado.getData();
        Uri uri = datos != null ? datos.getData() : null;
        if (resultado.getResultCode() != Activity.RESULT_OK || uri == null) {
            call.resolve(new JSObject()); // cancelado
            return;
        }
        // El proveedor puede tener que descargar el archivo: fuera del hilo principal
        new Thread(() -> {
            try {
                JSObject r = new JSObject();
                r.put("texto", new String(leer(uri), StandardCharsets.UTF_8));
                call.resolve(r);
            } catch (Exception e) {
                call.reject("No se pudo leer el archivo: " + e.getMessage()
                    + ". Prueba a elegirlo desde «Mis archivos» (menú lateral del selector).", e);
            }
        }).start();
    }

    /** Lee con openInputStream y, si el proveedor lo rechaza, con un descriptor de archivo. */
    private byte[] leer(Uri uri) throws Exception {
        ContentResolver cr = getContext().getContentResolver();
        try (InputStream in = cr.openInputStream(uri)) {
            if (in == null) throw new Exception("no se pudo abrir el archivo");
            return volcar(in);
        } catch (SecurityException primero) {
            try (ParcelFileDescriptor pfd = cr.openFileDescriptor(uri, "r")) {
                if (pfd == null) throw primero;
                try (InputStream in = new FileInputStream(pfd.getFileDescriptor())) {
                    return volcar(in);
                }
            } catch (Exception segundo) {
                throw primero; // el mensaje original es el más informativo
            }
        }
    }

    private static byte[] volcar(InputStream in) throws Exception {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[65536];
        int n;
        while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
        return out.toByteArray();
    }
}
