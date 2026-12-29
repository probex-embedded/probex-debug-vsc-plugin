// SPDX-License-Identifier: BSD-3-Clause
"use strict";
// Synthetic motor-control registers. Only the recorded example and the
// standalone review workbench consume this data. No real board uses it.
function motorRegisters(target,scene){
  const on=Number(scene.pwmOn);
  const rows=target.rv?[
    ["Motor","PWM_CTRL",target.ram+20,"示例逻辑值","EN",0,0,on],
    ["PWM0","PWM0.GCR",0xF04200F0,"计数器控制","CEN",7,7,on],
    ["PWM0","PWM0.RLD",0xF0420008,"重载值","RLD",27,4,4999],
    ["PWM0","PWM0.CMP0",0xF042000C,"比较值","CMP",27,4,1250],
    ["ADC0","ADC0.CFG0",0xF0101108,"ADC 配置","ADC_AHB_EN",29,29,1]
  ]:[
    ["PWM","PWM_CTRL",0x40380000,"PWM · 使能","EN",0,0,on],
    ["PWM","PWM_PERIOD",0x40380004,"PWM · 周期","PERIOD",15,0,4999],
    ["PWM","PWM_COMPARE",0x40380008,"PWM · 比较值","COMPARE",15,0,1250],
    ["ADC","ADC_RESULT",0x411F0080,"ADC · 峰值","RESULT",11,0,scene.rawPeak],
    ["ADC","ADC_CTRL",0x411F0000,"ADC · 使能","ENABLE",0,0,1],
    ["GPIO","GPIO_OUT",0x40310000,"GPIO · 输出","OUT2",2,2,1]
  ];
  return rows.map(([group,name,address,description,field,msb,lsb,value],id)=>({
    id,group,name,address,description,value:(value<<lsb)>>>0,
    field:{name:field,msb,lsb,bits:lsb===msb?String(lsb):msb+":"+lsb,value}
  }));
}
if(typeof module==="object")module.exports={motorRegisters};

