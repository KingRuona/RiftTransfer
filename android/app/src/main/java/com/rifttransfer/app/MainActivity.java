package com.rifttransfer.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Bundle;
import android.os.Environment;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.webkit.JavascriptInterface;
import android.webkit.JsPromptResult;
import android.webkit.JsResult;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

/**
 * RiftTransfer for Android.
 *
 * A thin app around the RiftTransfer web page that the PC serves. It remembers
 * the PC's address, opens the page full screen, and wires up the things a
 * plain WebView does not do by itself: the file picker, downloads and dialogs.
 */
public class MainActivity extends Activity {

    private static final String PREFS = "rift";
    private static final String KEY_SERVER = "server";
    private static final int REQUEST_FILES = 1001;

    private static final int BG = 0xFF0B0B14;
    private static final int PANEL = 0xFF171626;
    private static final int BORDER = 0xFF37334F;
    private static final int ACCENT = 0xFF7C4DFF;
    private static final int TEXT = 0xFFF1F0FA;
    private static final int MUTED = 0xFF9794B3;

    private WebView webView;
    private View setupView;
    private EditText addressInput;
    private TextView setupMessage;
    private ValueCallback<Uri[]> filePathCallback;
    private String currentOrigin = "";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        // Big transfers take a while; do not let the screen go to sleep
        // while the app is open.
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        getWindow().setStatusBarColor(BG);
        getWindow().setNavigationBarColor(BG);

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(BG);

        webView = buildWebView();
        webView.setVisibility(View.GONE);
        root.addView(webView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        setupView = buildSetupView();
        root.addView(setupView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        setContentView(root);

        String saved = prefs().getString(KEY_SERVER, "");
        if (saved == null || saved.isEmpty()) {
            showSetup(null);
        } else {
            currentOrigin = saved;
            openServer(saved, null);
        }
    }

    private SharedPreferences prefs() {
        return getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    // ---------------------------------------------------------------
    // The web page
    // ---------------------------------------------------------------

    private WebView buildWebView() {
        WebView view = new WebView(this);
        view.setBackgroundColor(BG);

        WebSettings settings = view.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true); // keeps this phone paired
        settings.setAllowFileAccess(false);

        view.addJavascriptInterface(new Bridge(), "RiftApp");

        view.setWebViewClient(new WebViewClient() {
            @Override
            public void onReceivedError(WebView v, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) {
                    showSetup("Could not reach the PC at " + currentOrigin
                            + "\n\nMake sure RiftTransfer is running on the PC and that this phone "
                            + "is on the same Wi-Fi. If the PC's address changed, type the new one.");
                }
            }
        });

        view.setWebChromeClient(new WebChromeClient() {
            // <input type="file"> does nothing in a WebView unless we open the picker ourselves.
            @Override
            public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                if (filePathCallback != null) {
                    filePathCallback.onReceiveValue(null);
                }
                filePathCallback = callback;

                try {
                    startActivityForResult(params.createIntent(), REQUEST_FILES);
                } catch (ActivityNotFoundException e) {
                    filePathCallback = null;
                    Toast.makeText(MainActivity.this,
                            "No file picker found on this phone.", Toast.LENGTH_LONG).show();
                    return false;
                }
                return true;
            }

            // The page asks for a device name while pairing with prompt().
            @Override
            public boolean onJsPrompt(WebView v, String url, String message,
                                      String defaultValue, final JsPromptResult result) {
                final EditText input = new EditText(MainActivity.this);
                input.setText(defaultValue);
                input.setSingleLine(true);
                input.setSelectAllOnFocus(true);

                new AlertDialog.Builder(MainActivity.this)
                        .setMessage(message)
                        .setView(input)
                        .setPositiveButton("OK", (dialog, which) ->
                                result.confirm(input.getText().toString()))
                        .setNegativeButton("Cancel", (dialog, which) -> result.cancel())
                        .setOnCancelListener(dialog -> result.cancel())
                        .show();
                return true;
            }

            @Override
            public boolean onJsConfirm(WebView v, String url, String message, final JsResult result) {
                new AlertDialog.Builder(MainActivity.this)
                        .setMessage(message)
                        .setPositiveButton("OK", (dialog, which) -> result.confirm())
                        .setNegativeButton("Cancel", (dialog, which) -> result.cancel())
                        .setOnCancelListener(dialog -> result.cancel())
                        .show();
                return true;
            }

            @Override
            public boolean onJsAlert(WebView v, String url, String message, final JsResult result) {
                new AlertDialog.Builder(MainActivity.this)
                        .setMessage(message)
                        .setPositiveButton("OK", (dialog, which) -> result.confirm())
                        .setOnCancelListener(dialog -> result.cancel())
                        .show();
                return true;
            }
        });

        // Downloads: hand the (short-lived) link to Android's download manager,
        // so big files stream to the Downloads folder with a notification.
        view.setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) -> {
            try {
                String name = URLUtil.guessFileName(url, contentDisposition, mimeType);

                DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url));
                request.setTitle(name);
                request.setNotificationVisibility(
                        DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name);
                if (mimeType != null && !mimeType.isEmpty()) {
                    request.setMimeType(mimeType);
                }

                DownloadManager manager = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
                manager.enqueue(request);

                Toast.makeText(MainActivity.this,
                        "Downloading " + name + " to your Downloads folder", Toast.LENGTH_LONG).show();
            } catch (Exception e) {
                Toast.makeText(MainActivity.this,
                        "Could not start the download: " + e.getMessage(), Toast.LENGTH_LONG).show();
            }
        });

        return view;
    }

    /** Lets the web page ask the app to show the "PC address" screen again. */
    public class Bridge {
        @JavascriptInterface
        public void changeServer() {
            runOnUiThread(() -> showSetup(null));
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQUEST_FILES) {
            if (filePathCallback != null) {
                Uri[] results = WebChromeClient.FileChooserParams.parseResult(resultCode, data);
                filePathCallback.onReceiveValue(results);
                filePathCallback = null;
            }
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    @Override
    public void onBackPressed() {
        if (webView.getVisibility() == View.VISIBLE && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onDestroy() {
        if (filePathCallback != null) {
            filePathCallback.onReceiveValue(null);
            filePathCallback = null;
        }
        webView.destroy();
        super.onDestroy();
    }

    // ---------------------------------------------------------------
    // Choosing the PC
    // ---------------------------------------------------------------

    private void openServer(String origin, String pairCode) {
        currentOrigin = origin;
        setupView.setVisibility(View.GONE);
        webView.setVisibility(View.VISIBLE);

        String url = origin;
        if (pairCode != null && !pairCode.isEmpty()) {
            url = origin + "?pair=" + Uri.encode(pairCode);
        }
        webView.loadUrl(url);
    }

    private void showSetup(String message) {
        webView.setVisibility(View.GONE);
        setupView.setVisibility(View.VISIBLE);

        if (message != null) {
            setupMessage.setText(message);
            setupMessage.setTextColor(0xFFFFB38A);
        } else {
            setupMessage.setText("Open RiftTransfer on your PC. The address is shown at the bottom "
                    + "left of its dashboard, for example 172.20.10.2:8765. Type it below, or paste "
                    + "a pairing link.");
            setupMessage.setTextColor(MUTED);
        }

        String saved = prefs().getString(KEY_SERVER, "");
        if (saved != null && !saved.isEmpty()) {
            addressInput.setText(saved.replace("http://", "").replace("/", ""));
        }
    }

    private void connectFromInput() {
        Uri parsed = parseAddress(addressInput.getText().toString());
        if (parsed == null) {
            setupMessage.setText("That does not look like an address. Example: 172.20.10.2:8765");
            setupMessage.setTextColor(0xFFFFB38A);
            return;
        }

        String origin = originOf(parsed);
        prefs().edit().putString(KEY_SERVER, origin).apply();

        InputMethodManager keyboard = (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
        if (keyboard != null) {
            keyboard.hideSoftInputFromWindow(addressInput.getWindowToken(), 0);
        }

        // A pasted pairing link starts pairing straight away.
        openServer(origin, parsed.getQueryParameter("pair"));
    }

    private static Uri parseAddress(String raw) {
        String text = raw == null ? "" : raw.trim();
        if (text.isEmpty()) {
            return null;
        }
        if (!text.contains("://")) {
            text = "http://" + text;
        }
        Uri uri = Uri.parse(text);
        String host = uri.getHost();
        if (host == null || host.isEmpty()) {
            return null;
        }
        return uri;
    }

    private static String originOf(Uri uri) {
        int port = uri.getPort() == -1 ? 8765 : uri.getPort();
        String scheme = uri.getScheme() == null ? "http" : uri.getScheme();
        return scheme + "://" + uri.getHost() + ":" + port + "/";
    }

    private View buildSetupView() {
        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(BG);
        scroll.setFillViewport(true);

        LinearLayout column = new LinearLayout(this);
        column.setOrientation(LinearLayout.VERTICAL);
        column.setGravity(Gravity.CENTER_VERTICAL);
        column.setPadding(dp(24), dp(40), dp(24), dp(40));

        TextView title = new TextView(this);
        title.setText("RiftTransfer");
        title.setTextColor(TEXT);
        title.setTextSize(30);
        title.setTypeface(Typeface.DEFAULT_BOLD);

        TextView subtitle = new TextView(this);
        subtitle.setText("Connect to your PC");
        subtitle.setTextColor(0xFFB99BFF);
        subtitle.setTextSize(16);
        subtitle.setPadding(0, dp(4), 0, dp(20));

        setupMessage = new TextView(this);
        setupMessage.setTextSize(15);
        setupMessage.setLineSpacing(0, 1.2f);
        setupMessage.setPadding(0, 0, 0, dp(20));

        addressInput = new EditText(this);
        addressInput.setHint("172.20.10.2:8765");
        addressInput.setHintTextColor(MUTED);
        addressInput.setTextColor(TEXT);
        addressInput.setSingleLine(true);
        addressInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        addressInput.setImeOptions(EditorInfo.IME_ACTION_GO);
        addressInput.setPadding(dp(16), dp(14), dp(16), dp(14));
        GradientDrawable field = new GradientDrawable();
        field.setColor(PANEL);
        field.setCornerRadius(dp(12));
        field.setStroke(dp(1), BORDER);
        addressInput.setBackground(field);
        addressInput.setOnEditorActionListener((v, actionId, event) -> {
            connectFromInput();
            return true;
        });

        Button connect = new Button(this);
        connect.setText("Connect");
        connect.setAllCaps(false);
        connect.setTextColor(0xFFFFFFFF);
        connect.setTextSize(16);
        GradientDrawable button = new GradientDrawable();
        button.setColor(ACCENT);
        button.setCornerRadius(dp(12));
        connect.setBackground(button);
        connect.setOnClickListener(v -> connectFromInput());

        LinearLayout.LayoutParams buttonParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(52));
        buttonParams.topMargin = dp(16);

        column.addView(title);
        column.addView(subtitle);
        column.addView(setupMessage);
        column.addView(addressInput, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        column.addView(connect, buttonParams);

        scroll.addView(column, new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        return scroll;
    }
}
