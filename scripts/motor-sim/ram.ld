ENTRY(_start)
MEMORY {
  ILM (rx) : ORIGIN = 0, LENGTH = 256K
  DLM (rw) : ORIGIN = 0x200000, LENGTH = DEFINED(__dlm_size) ? __dlm_size : 256K
}
SECTIONS {
  .start : { KEEP(*(.start)) } > ILM
  .text : { *(.text*) *(.rodata*) . = ALIGN(8); } > ILM
  .data : {
    __data_start__ = .;
    *(.data*) *(.sdata*) *(.bss*) *(.sbss*) *(COMMON)
    . = ALIGN(8);
    __data_end__ = .;
  } > DLM AT> ILM
  __data_load_addr__ = LOADADDR(.data);
  .transport (NOLOAD) : { up = .; . += 256; down = .; . += 64; } > DLM
  _stack = ORIGIN(DLM) + LENGTH(DLM);
}
