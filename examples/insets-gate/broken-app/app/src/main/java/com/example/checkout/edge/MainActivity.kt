package com.example.checkout.edge

import android.os.Bundle
import android.view.View
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.Button
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        @Suppress("DEPRECATION")
        window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
        setContent {
            CheckoutComposeScreen()
        }
    }
}

@Composable
fun CheckoutComposeScreen() {
    Scaffold { _ ->
        Column(modifier = Modifier.fillMaxWidth()) {
            Button(
                onClick = {},
                modifier = Modifier.testTag("btn_compose_submit"),
            ) {
                Text("Submit Order")
            }
        }
    }
}

@Composable
fun FullscreenPromoOverlay() {
    Box(modifier = Modifier.fillMaxSize().testTag("promo_overlay_cta")) {
        Text("Claim Offer")
    }
}
