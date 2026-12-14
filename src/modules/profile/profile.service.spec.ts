import { Test, TestingModule } from '@nestjs/testing';
import { ProfileService } from './profile.service';
import { PrismaService } from '../../prisma/prisma.service';

describe('ProfileService', () => {
  let service: ProfileService;

  const mockPrismaService = {
    user: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
    },
    address: {
      create: jest.fn(),
      createMany: jest.fn(),
    },
    pet: {
      create: jest.fn(),
      createMany: jest.fn(),
    },
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProfileService,
        { provide: PrismaService, useValue: mockPrismaService },
      ],
    }).compile();

    service = module.get<ProfileService>(ProfileService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('should persist normalized phone during createOrUpdateProfile when provided', async () => {
    mockPrismaService.user.findUnique.mockResolvedValue({
      id: 'user-1',
      name: 'Test User',
      email: 'test@example.com',
      phone: null,
      isEmailVerified: true,
      isPhoneVerified: false,
      isProfileComplete: false,
      addresses: [],
      pets: [],
    });
    mockPrismaService.user.findFirst.mockResolvedValue(null);
    mockPrismaService.user.update.mockResolvedValue({});

    await service.createOrUpdateProfile('user-1', {
      name: 'Test User',
      email: 'test@example.com',
      phone: '9876543210',
    });

    expect(mockPrismaService.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'user-1' },
        data: expect.objectContaining({
          phone: '+919876543210',
          isPhoneVerified: false,
        }),
      }),
    );
  });
});
