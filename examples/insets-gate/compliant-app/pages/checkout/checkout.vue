<template>
  <view class="page-root" :style="{ paddingTop: statusBarHeight + 'px' }">
    <view class="custom-nav">
      <text class="nav-title">Order Checkout</text>
    </view>
    <view class="footer-bar" :style="{ paddingBottom: bottomInset + 'px' }">
      <button id="uni_btn_confirm" class="pay-btn">Confirm Payment</button>
    </view>
  </view>
</template>

<script setup>
const windowInfo = uni.getWindowInfo();
const statusBarHeight = windowInfo.statusBarHeight || 0;
const bottomInset = (windowInfo.safeAreaInsets && windowInfo.safeAreaInsets.bottom) || 0;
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
  padding-bottom: env(safe-area-inset-bottom);
}
</style>
