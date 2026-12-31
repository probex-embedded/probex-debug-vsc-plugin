// SPDX-License-Identifier: BSD-3-Clause
// Compiled with the unified Loader's init/deinit and ROM read/program
// wrappers. The host owns a fresh, saved ILM loan for every transaction.
static bool valid_sector(uint32_t offset, uint32_t size)
{
    uint32_t capacity = nor_config.device_info.size_in_kbytes << 10;
    return xpi_inited && size == 4096 && (offset & 4095) == 0 &&
        offset < capacity && capacity - offset >= size &&
        nor_config.device_info.page_size == 256 &&
        nor_config.device_info.sector_size_kbytes == 4;
}

uint32_t flash_erase(uint32_t base, uint32_t offset, uint32_t size)
{
    if (!valid_sector(offset, size)) return status_invalid_argument;
    if (ROMAPI_SUPPORTS_HYBRIDXPI()) offset += base;
    return ROM_API_TABLE_ROOT->xpi_nor_driver_if->erase(xpi_base, channel, &nor_config, offset, size);
}

// The CRC word immediately follows the sector buffer. Reading it must
// leave the original bytes intact for a subsequent short patch.
uint32_t flash_verify_checksum(uint32_t base, uint32_t offset, uint32_t size, uint32_t *out)
{
    if (!valid_sector(offset, size) || !out) return status_invalid_argument;
    uint8_t *data = (uint8_t *)out - size;
    uint32_t status = flash_read(base, (uint32_t *)data, offset, size);
    if (status) return status;
    uint32_t crc = 0xffffffffU;
    for (unsigned i = 0; i < size; ++i) {
        crc ^= data[i];
        for (unsigned n = 0; n < 8; ++n)
            crc = (crc >> 1) ^ (0xedb88320U & (0U - (crc & 1U)));
    }
    *out = ~crc;
    return status_success;
}

// Only called after the host has journaled the complete before-image.
// Invalidate the staging data before reading NOR so a short or missing
// read cannot silently verify the program buffer.
uint32_t flash_patch_sector(uint32_t base, uint32_t offset, uint32_t *data, uint32_t size)
{
    if (!valid_sector(offset, size) || !data) return status_invalid_argument;
    uint32_t status = flash_erase(base, offset, size);
    if (status) return status;
    status = flash_program(base, offset, data, size);
    if (status) return status;
    for (unsigned i = 0; i < size/4; ++i) data[i] = ~data[i];
    return flash_read(base, data, offset, size);
}
