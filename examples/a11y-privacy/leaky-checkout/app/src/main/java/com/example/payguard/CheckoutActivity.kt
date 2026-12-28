package com.example.payguard

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics

// Synthetic offline fixture intentionally missing FLAG_SECURE and masking.
class CheckoutActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // window.addFlags(WindowManager.LayoutParams.FLAG_SECURE) // commented out -> AP101
        setContent {
            CheckoutPaymentScreen(cardNumber = "", cvv = "", customerEmail = "")
        }
    }
}

@Composable
fun CheckoutPaymentScreen(cardNumber: String, cvv: String, customerEmail: String) {
    Column {
        OutlinedTextField(
            value = cvv,
            onValueChange = {},
            label = { Text("Card CVV") },
            modifier = Modifier.semantics {
                contentDescription = "CVV for card $cardNumber and $customerEmail"
            },
        )
    }
}
