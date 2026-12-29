/* HPM5151 Hart 0. Tiny subregions of ILM (256 KiB) and DLM (128 KiB). */
OUTPUT_ARCH(riscv)
ENTRY(_start)
MEMORY
{
    CODE (rx) : ORIGIN = 0x00030000, LENGTH = 1536
    DATA (rw) : ORIGIN = 0x00210000, LENGTH = 1536
}
PHDRS
{
    code PT_LOAD FLAGS(5);
    data PT_LOAD FLAGS(6);
}
SECTIONS
{
    .text : { *(.text._start) *(.text .text.*) FILL(0x0100) . = ALIGN(4); } > CODE :code
    .data : {
        *(.counter) *(.checksum) *(.triangle) *(.square)
        . = 0x20;
        *(.rtt)
        . = 0x80;
        *(.up) *(.down)
        *(.data .data.* .rodata .rodata.* .srodata.*)
        . = ALIGN(4);
    } > DATA :data
    .bss (NOLOAD) : { *(.bss .bss.* .sbss .sbss.* COMMON) } > DATA :data
    ASSERT(_start == ORIGIN(CODE), "Unexpected entry address")
    ASSERT(counter == ORIGIN(DATA) && checksum == ORIGIN(DATA) + 4, "Unexpected variable layout")
    ASSERT(triangle == 0x210008 && square == 0x21000c, "Unexpected signal layout")
    ASSERT(_SEGGER_RTT == 0x210020, "Unexpected RTT control block")
    ASSERT(SIZEOF(.bss) == 0, "No runtime BSS initialization")
}
