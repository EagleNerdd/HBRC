import React from 'react';
import { Spin } from 'antd';

export default function FullScreenSpinner({ tip = 'Loading...', zIndex }: { tip?: string; zIndex?: number }) {
  return <Spin tip={tip} fullscreen spinning={true} size="large" style={{ zIndex }} />;
}
