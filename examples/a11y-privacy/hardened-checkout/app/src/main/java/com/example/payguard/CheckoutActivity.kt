package com.example.payguard

import android.os.Bundle
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.invisibleToUser
import androidx.compose.ui.semantics.password
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.PasswordVisualTransformation

// Synthetic hardened offline fixture with FLAG_SECURE, masking, and a11y privacy guards.
class CheckoutActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        setContent {
            CheckoutPaymentScreen(cvv = "")
        }
    }
}

@Composable
fun CheckoutPaymentScreen(cvv: String) {
    Column {
        OutlinedTextField(
            value = cvv,
            onValueChange = {},
            label = { Text("Card CVV") },
            visualTransformation = PasswordVisualTransformation(),
            modifier = Modifier.semantics {
                password()
                invisibleToUser()
                contentDescription = "Card security code input"
            },
        )
    }
}
