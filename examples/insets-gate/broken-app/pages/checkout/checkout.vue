<template>
  <view class="page-root">
    <view class="custom-nav">
      <text class="nav-title">Order Checkout</text>
    </view>
    <view class="footer-bar">
      <button id="uni_btn_confirm" class="pay-btn">Confirm Payment</button>
    </view>
  </view>
</template>

<script setup>
// Intentionally omits statusBarHeight / safeAreaInsets / uni.getWindowInfo for fixture testing
</script>

<style scoped>
.custom-nav {
  height: 44px;
}
.footer-bar {
  position: fixed;
  bottom: 0;
  left: 0;
  right: 0;
}
</style>
